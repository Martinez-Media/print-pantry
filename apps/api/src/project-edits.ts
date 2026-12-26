import { randomUUID } from 'node:crypto';
import { lstat, mkdir } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import { Readable } from 'node:stream';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { isProjectId, projectIdPattern, type ProjectEdits } from '@print-pantry/contracts';
import { inTransaction, libraryMutationLock, transaction, withLockedClient } from '@print-pantry/db';
import { classifyLibraryExtension, Invalid3mfError } from '@print-pantry/indexer';
import type { createAuth } from './auth.js';
import { openManagedFile } from './files.js';
import { hashStoredFile, importLimits, IntakeError, pathKey, portablePath, safeDirectory, storeStream } from './import-storage.js';
import { putVerifiedFile } from './library-publication.js';
import { syncDirectoryChain } from './publication-storage.js';
import { createPreviewLimiter } from './preview-limit.js';
import { libraryError } from './catalog.js';
import { idSchema, revisionSchema, uuid } from './print-core.js';
import { checkEditDirectory, draftPath, editStorage, inspectDraft, publishedPath, removeUnregisteredDraft, type EditOptions } from './project-edit-storage.js';
import { findSnapshot, openSnapshotFile, publishSnapshot, snapshotHistory } from './project-snapshots.js';

type EditRow = {
  id: string; project_id: string; upload_key: string; ordinal: number; name: string; published_name: string;
  content_hash: string; size_bytes: string; mtime_ms: string; storage: Awaited<ReturnType<typeof editStorage>>;
  created_by: string; created_at: Date; published_at: Date | null; discarded_at: Date | null;
  asset_id: string | null; version_id: string | null;
};
type Upload = {
  projectId: string; actorId: string; name: string; uploadKey: string; expectedRevision: number; stream: Readable;
};
const limitUploads = createPreviewLimiter(2, 0);
const base = '/catalog/projects/:id/edits';
const params = { type: 'object', required: ['id'], properties: { id: { type: 'string', pattern: projectIdPattern } } };
const editParams = { ...params, required: ['id', 'editId'], properties: { ...params.properties, editId: idSchema } };

export async function project(client: Pick<PoolClient, 'query'>, id: string, actorId?: string, lock = false) {
  if (!isProjectId(id)) throw new IntakeError('Invalid project ID');
  if (actorId) {
    const actor = await client.query(`SELECT id FROM users WHERE id=$1 AND role='operator' AND disabled_at IS NULL ${lock ? 'FOR SHARE' : ''}`, [actorId]);
    if (!actor.rowCount) throw new IntakeError('Operator access required', 403);
  }
  const { rows } = await client.query<{ relative_path: string; storage_kind: string; missing_at: Date | null }>(
    `SELECT relative_path,storage_kind,missing_at FROM projects WHERE id=$1 ${lock ? 'FOR UPDATE' : ''}`, [id]);
  if (!rows.length) throw new IntakeError('Project not found', 404);
  if (rows[0].storage_kind !== 'managed' || rows[0].missing_at) {
    throw new IntakeError('Choose an available managed project.', 409);
  }
  return rows[0].relative_path;
}

export async function history(client: PoolClient, projectId: string) {
  const { rows } = await client.query<EditRow>(
    'SELECT * FROM project_edits WHERE project_id=$1 ORDER BY ordinal DESC', [projectId]);
  // Immutable records have exactly one creation and at most one terminal transition.
  const snapshots = await snapshotHistory(client, projectId);
  const revision = snapshots.revision + rows.length + rows.filter(row => row.published_at || row.discarded_at).length;
  const result: ProjectEdits = { projectId, revision, snapshots: snapshots.snapshots, edits: rows.filter(row => !row.discarded_at).map(row => ({
    id: row.id, name: row.name, publishedName: row.published_name, sizeBytes: Number(row.size_bytes),
    contentHash: row.content_hash, createdAt: row.created_at.toISOString(), publishedAt: row.published_at?.toISOString() ?? null,
    assetId: row.asset_id, versionId: row.version_id,
    downloadUrl: row.asset_id ? `/api/catalog/assets/${row.asset_id}/download?versionId=${row.version_id}`
      : `/api/catalog/projects/${projectId}/edits/${row.id}/download`,
  })) };
  return { rows, result, count: rows.length + snapshots.count,
    bytes: rows.reduce((sum, edit) => sum + Number(edit.size_bytes), snapshots.bytes) };
}

export function checkRevision(result: ProjectEdits, expected: number) {
  if (result.revision !== expected) throw new IntakeError('Project edits changed. Refresh and review before continuing.', 409);
}

async function catalogNames(client: PoolClient, projectId: string) {
  const { rows } = await client.query<{ name: string; label: string | null; path: string }>(
    `SELECT a.name,v.display_name AS label,a.project_relative_path AS path FROM assets a
     LEFT JOIN asset_versions v ON v.id=a.current_version_id WHERE a.project_id=$1`, [projectId]);
  return new Set(rows.flatMap(row => [row.name, row.label ?? row.name, row.path.split('/')[0]]).map(pathKey));
}

export async function ingestProjectEdit(pool: Pool, options: EditOptions, input: Upload): Promise<ProjectEdits> {
  const { projectId, actorId, name, stream, expectedRevision } = input;
  if (!new RegExp(uuid).test(input.uploadKey) || !new RegExp(uuid).test(actorId)) throw new IntakeError('Invalid operator or upload key');
  const uploadKey = input.uploadKey.toLowerCase();
  const extension = extname(portablePath(name));
  if (name.includes('/') || name.startsWith('.') || !name.trim() || Buffer.byteLength(name) > 170 ||
      !['.stl', '.3mf'].includes(extension.toLowerCase())) {
    throw new IntakeError('Choose a single STL or 3MF filename of at most 170 bytes.');
  }
  return limitUploads(async () => {
    const projectPath = await project(pool, projectId, actorId);
    const storage = await editStorage(options, projectPath);
    const id = randomUUID();
    const path = draftPath(projectId, id);
    const root = storage.intake.path;
    await safeDirectory(root, `project-edits/${projectId}`);
    const directory = join(root, dirname(path));
    await mkdir(directory, { mode: 0o700 });
    const owned = await lstat(directory);
    let keep = false;
    try {
      const { size, hash } = await storeStream(stream, root, path, importLimits.uploadBytes);
      const mtime = await inspectDraft(root, path, name);
      await syncDirectoryChain(root, dirname(path));
      return await transaction(pool, async client => {
        const currentPath = await project(client, projectId, actorId, true);
        await editStorage(options, currentPath, storage);
        const { rows, result, bytes, count } = await history(client, projectId);
        const prior = rows.find(row => row.upload_key === uploadKey);
        if (prior) {
          if (prior.discarded_at || prior.name !== name || prior.content_hash !== hash || prior.created_by !== actorId) {
            throw new IntakeError('Upload key was used for different or discarded content. Choose a new key.', 409);
          }
          const handle = await openManagedFile(root, { ...prior, relative_path: draftPath(projectId, prior.id) });
          await handle.close();
          return result;
        }
        checkRevision(result, expectedRevision);
        if (count >= importLimits.files || result.edits.filter(edit => !edit.publishedAt).length >= importLimits.uploads ||
            bytes + size > importLimits.totalBytes) {
          throw new IntakeError('Project edit history or private draft limit reached.', 413);
        }
        const used = await catalogNames(client, projectId);
        for (const row of rows) used.add(pathKey(row.published_name));
        let ordinal = rows[0]?.ordinal ?? 0;
        let label: string;
        do { label = `${name.slice(0, -extension.length)} (edit ${++ordinal})${extension}`; } while (used.has(pathKey(label)));
        await client.query(`INSERT INTO project_edits
          (id,project_id,upload_key,ordinal,name,published_name,content_hash,size_bytes,mtime_ms,storage,created_by)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [id, projectId, uploadKey, ordinal, name, label, hash, size, mtime, storage, actorId]);
        const updated = await history(client, projectId);
        // Never unlink bytes if the database connection drops while confirming COMMIT.
        keep = true;
        return updated.result;
      });
    } finally {
      if (!keep) {
        await editStorage(options, projectPath, storage);
        await removeUnregisteredDraft(join(root, path), owned);
      }
    }
  });
}

async function publish(client: PoolClient, options: EditOptions, projectPath: string, edit: EditRow, actor: string) {
  const { project_id: projectId, id, published_name: name, content_hash: hash, size_bytes: size } = edit;
  if ((await catalogNames(client, projectId)).has(pathKey(name))) {
    throw new IntakeError('The proposed filename now conflicts with a catalog file. Review and upload again.', 409);
  }
  const { intake, managed } = await editStorage(options, projectPath, edit.storage);
  const destination = publishedPath(projectId, id, name);
  const handle = await openManagedFile(intake.path, { ...edit, relative_path: draftPath(projectId, id) });
  try {
    await safeDirectory(managed.path, dirname(destination));
    if (await checkEditDirectory(managed.path, destination)) {
      // A crash after linking can leave a complete file without a catalog row.
      const existing = await hashStoredFile(managed.path, destination, { sync: true });
      if (existing.size !== Number(size) || existing.hash !== hash) {
        throw new IntakeError('Published edit bytes differ from the draft. Nothing will be overwritten.', 409);
      }
      await syncDirectoryChain(managed.path, dirname(destination));
    } else {
      await putVerifiedFile(managed.path, destination, handle.createReadStream({ start: 0, autoClose: false }), Number(size), hash);
    }
  } finally { await handle.close(); }
  await editStorage(options, projectPath, edit.storage);
  const stats = await lstat(join(managed.path, destination));
  const mtime = Math.trunc(stats.mtimeMs);
  const asset = randomUUID(), version = randomUUID();
  const extension = extname(name).toLowerCase();
  await client.query(`INSERT INTO assets (id,project_id,storage_kind,relative_path,project_relative_path,name,sort_order,
    kind,extension,size_bytes,mtime_ms,inode,device,content_hash)
    SELECT $1,$2,'managed',$3,$4,$4,coalesce(max(sort_order),-1)+1,$5,$6,$7,$8,$9,$10,$11 FROM assets WHERE project_id=$2`,
  [asset, projectId, destination, name, classifyLibraryExtension(extension), extension, size, mtime, stats.ino, stats.dev, hash]);
  await client.query('INSERT INTO asset_versions (id,asset_id,content_hash,size_bytes,mtime_ms) VALUES ($1,$2,$3,$4,$5)',
    [version, asset, hash, size, mtime]);
  await client.query('UPDATE assets SET current_version_id=$2 WHERE id=$1', [asset, version]);
  await client.query('UPDATE project_edits SET published_at=now(),published_by=$2,asset_id=$3,version_id=$4 WHERE id=$1',
    [id, actor, asset, version]);
}

export function registerProjectEdits(server: FastifyInstance, pool: Pool, auth: ReturnType<typeof createAuth>,
  options: EditOptions & { previews?: { enqueue(id: string): void } }) {
  async function operation<T>(reply: FastifyReply, work: () => Promise<T>) {
    try { return await work(); }
    catch (error) {
      if (error instanceof IntakeError) return reply.code(error.status).send({ error: error.message });
      if (error instanceof Invalid3mfError) return reply.code(422).send({ error: 'Choose a valid 3MF package with model XML.' });
      try { return libraryError(reply, error); }
      catch (failure) {
        server.log.error({ err: failure }, 'Project edit failed');
        return reply.code(503).send({ error: 'Project edit failed. Check storage and refresh before retrying.' });
      }
    }
  }
  const guard = { onRequest: auth.operatorOnly };
  const mutation = [auth.operatorOnly, async (request: FastifyRequest, reply: FastifyReply) => {
    const owner = request.headers['x-expected-operator'];
    if (owner !== undefined && owner !== auth.currentUser(request).id) {
      return reply.code(403).send({ error: 'The signed-in operator changed. Reload and retry.' });
    }
  }];
  server.get<{ Params: { id: string } }>(base, { ...guard, schema: { params } }, (request, reply) =>
    operation(reply, () => transaction(pool, async client => {
      await project(client, request.params.id);
      return (await history(client, request.params.id)).result;
    }, true)));

  server.post<{ Params: { id: string }; Querystring: Pick<Upload, 'name' | 'uploadKey' | 'expectedRevision'>; Body: Readable }>(
    base, { onRequest: [...mutation, async (request, reply) => {
      if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/octet-stream') {
        return reply.code(415).send({ error: 'Upload using application/octet-stream.' });
      }
      if (Number(request.headers['content-length']) > importLimits.uploadBytes) {
        return reply.code(413).send({ error: 'Upload exceeds 256 MiB.' });
      }
    }], bodyLimit: importLimits.uploadBytes, schema: { params, querystring: {
      type: 'object', additionalProperties: false, required: ['name', 'uploadKey', 'expectedRevision'],
      properties: { name: { type: 'string', minLength: 1, maxLength: 170 }, uploadKey: idSchema, expectedRevision: revisionSchema },
    } } }, (request, reply) => operation(reply, async () => {
      const actorId = auth.currentUser(request).id;
      if (!(request.body instanceof Readable)) throw new IntakeError('Upload using application/octet-stream.', 415);
      return ingestProjectEdit(pool, options, { ...request.query, actorId, projectId: request.params.id, stream: request.body });
    }));

  type Params = { id: string; editId: string };
  server.get<{ Params: Params & { fileId: string } }>(`${base}/:editId/files/:fileId`, {
    ...guard, schema: { params: { ...editParams, required: [...editParams.required, 'fileId'],
      properties: { ...editParams.properties, fileId: idSchema } } },
  }, (request, reply) => operation(reply, async () => {
    const { id, editId, fileId } = request.params;
    const path = await project(pool, id);
    const draft = await findSnapshot(pool, id, editId);
    const item = draft?.changes.find(change => change.file?.assetId === fileId);
    if (!draft || draft.discarded_at || !item?.file) throw new IntakeError('Snapshot file not found.', 404);
    const { intake } = await editStorage(options, path, draft.storage);
    const handle = await openSnapshotFile(intake.path, id, item.file);
    reply.header('Cache-Control', 'private, no-store');
    reply.type('application/octet-stream').header('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(basename(item.path))}`);
    return reply.send(handle.createReadStream({ start: 0 }));
  }));
  server.get<{ Params: Params }>(`${base}/:editId/download`, { ...guard, schema: { params: editParams } },
    (request, reply) => operation(reply, async () => {
      const { id, editId } = request.params;
      const path = await project(pool, id);
      const edit = (await pool.query<EditRow>('SELECT * FROM project_edits WHERE project_id=$1 AND id=$2 AND discarded_at IS NULL',
        [id, editId])).rows[0];
      if (!edit) throw new IntakeError('Edit not found.', 404);
      const { intake } = await editStorage(options, path, edit.storage);
      const handle = await openManagedFile(intake.path, { ...edit, relative_path: draftPath(id, edit.id) });
      reply.type('application/octet-stream').header('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(edit.name)}`);
      return reply.send(handle.createReadStream({ start: 0 }));
    }));

  for (const action of ['publish', 'discard']) {
    server.post<{ Params: Params; Body: { expectedRevision: number } }>(`${base}/:editId/${action}`, {
      onRequest: mutation, schema: { params: editParams, body: { type: 'object', additionalProperties: false,
        required: ['expectedRevision'], properties: { expectedRevision: revisionSchema } } },
    }, (request, reply) => operation(reply, async () => {
      const { id, editId } = request.params;
      const actor = auth.currentUser(request).id;
      const decision = await withLockedClient(pool, libraryMutationLock, client => inTransaction(client, async () => {
        const path = await project(client, id, actor, true);
        const { rows, result } = await history(client, id);
        const single = rows.find(row => row.id === editId.toLowerCase());
        const edit = single ?? await findSnapshot(client, id, editId);
        if (!edit) throw new IntakeError('Edit not found.', 404);
        if (action === 'publish' ? edit.published_at : edit.discarded_at) return { result, published: false };
        if (edit.discarded_at || edit.published_at) throw new IntakeError('Only private drafts can be changed.', 409);
        checkRevision(result, request.body.expectedRevision);
        if ('changes' in edit) {
          if (action === 'publish') await publishSnapshot(client, options, path, edit, actor);
          else await client.query('UPDATE project_snapshots SET discarded_at=now(),decided_by=$2 WHERE id=$1', [edit.id, actor]);
          await client.query('UPDATE project_workspaces SET review_id=NULL WHERE project_id=$1', [id]);
        } else if (action === 'publish') {
          if (result.snapshots.some(snapshot => !snapshot.publishedAt)) {
            throw new IntakeError('Publish or discard the workspace snapshot before publishing another file.', 409);
          }
          await publish(client, options, path, edit, actor);
        } else await client.query('UPDATE project_edits SET discarded_at=now(),discarded_by=$2 WHERE id=$1', [edit.id, actor]);
        return { result: (await history(client, id)).result, published: action === 'publish' };
      }), () => { throw new IntakeError('Library changes are in progress. Refresh and retry.', 409); });
      if (decision.published) options.previews?.enqueue(id);
      return decision.result;
    }));
  }
}
