import { randomUUID } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { isProjectId, projectIdPattern, type ProjectWorkspaceStatus } from '@print-pantry/contracts';
import { inTransaction, withLockedClient } from '@print-pantry/db';
import { Invalid3mfError } from '@print-pantry/indexer';
import type { createAuth } from './auth.js';
import { libraryError } from './catalog.js';
import { clientPath, openManagedFile } from './files.js';
import { importLimits, IntakeError } from './import-storage.js';
import { InvalidMeshError } from './mesh-preview.js';
import { createPreviewLimiter } from './preview-limit.js';
import { idSchema, revisionSchema } from './print-core.js';
import { checkRevision, history, ingestProjectEdit, project } from './project-edits.js';
import { checkFolder, checkName, copyVerified, createFolder, entries, fingerprint, folderName, readStableFile,
  withFolder, workspacePrefix, type FolderStorage, type WorkspaceOptions } from './workspace-storage.js';

type Observation = {
  name: string; stamp: string; since: number; pending: boolean; error: string | null;
  limitedAt?: number;
};
type Workspace = {
  project_id: string; id: string; enabled_by: string; storage: FolderStorage;
  files: Observation[]; checked_at: Date | null; error: string | null;
};
type Command = { expectedRevision: number; folderId: string; assetId: string; versionId: string };
const base = '/catalog/projects/:id/workspace';
const params = { type: 'object', required: ['id'], properties: { id: { type: 'string', pattern: projectIdPattern } } };
const interval = 15_000;
const limit = createPreviewLimiter(2, 0);

async function current(client: PoolClient, projectId: string) {
  return (await client.query<Workspace>('SELECT * FROM project_workspaces WHERE project_id=$1', [projectId])).rows[0];
}

async function status(client: PoolClient, options: WorkspaceOptions, projectId: string, actor: string): Promise<ProjectWorkspaceStatus> {
  const row = await current(client, projectId);
  const configured = Boolean(options.workspaceRoot);
  const prefix = configured && row && !row.error && row.enabled_by === actor ? workspacePrefix(options) : undefined;
  const name = row && folderName(projectId, row.id);
  const { rows } = await client.query<{ revision: number }>(`SELECT (count(*) + count(published_at) + count(discarded_at))::int
    AS revision FROM project_edits WHERE project_id=$1`, [projectId]);
  return { configured, revision: rows[0].revision, folder: row ? {
    id: row.id, owner: row.enabled_by === actor, clientPath: clientPath(prefix, name),
    checkedAt: row.checked_at?.toISOString() ?? null, error: row.error,
    files: row.files.map(file => ({ name: file.name, pending: file.pending, error: file.error,
      clientPath: file.error || file.pending ? null : clientPath(prefix, `${name}/${file.name}`) })),
  } : null };
}

async function copyFile(client: PoolClient, options: WorkspaceOptions, row: Workspace, actor: string, command: Command) {
  const path = await project(client, row.project_id, actor, true);
  checkRevision((await history(client, row.project_id)).result, command.expectedRevision);
  const recheck = () => checkFolder(options, path, folderName(row.project_id, row.id), row.storage);
  await recheck();
  const file = (await client.query<{
    name: string; relative_path: string; size_bytes: string; mtime_ms: string; content_hash: string;
  }>(`SELECT a.name,a.relative_path,a.size_bytes,a.mtime_ms,v.content_hash FROM assets a
    JOIN asset_versions v ON v.id=a.current_version_id AND v.asset_id=a.id
    WHERE a.project_id=$1 AND a.id=$2 AND v.id=$3 AND a.storage_kind='managed'
      AND a.missing_at IS NULL AND v.missing_at IS NULL AND v.content_hash=a.content_hash
      AND v.size_bytes=a.size_bytes FOR SHARE OF a,v`, [row.project_id, command.assetId, command.versionId])).rows[0];
  if (!file) throw new IntakeError('File version changed or unavailable. Reload the project.', 409);
  checkName(file.name);
  const size = Number(file.size_bytes);
  if (size <= 0 || size > importLimits.uploadBytes) throw new IntakeError('Choose a nonempty model up to 256 MiB.', 413);
  const source = await openManagedFile(options.managedRoot, file);
  try {
    const stamp = await withFolder(row.storage, (directory, handle) =>
      copyVerified(directory, handle, file.name, source, size, file.content_hash, recheck));
    const files = row.files.filter(entry => entry.name !== file.name).slice(-(importLimits.uploads - 1));
    files.push({ name: file.name, stamp, since: Date.now(), pending: false, error: null });
    await client.query('UPDATE project_workspaces SET files=$2 WHERE id=$1', [row.id, JSON.stringify(files)]);
  } finally { await source.close(); }
}

function issue(error: unknown) {
  if (error instanceof IntakeError || error instanceof InvalidMeshError) return error.message;
  if (error instanceof Invalid3mfError) return 'Incomplete or invalid 3MF. Save the full project again.';
  return 'Working folder unavailable or changed. Check storage and try again.';
}

async function scan(pool: Pool, client: PoolClient, options: WorkspaceOptions, row: Workspace, expectedRevision?: number) {
  const projectId = row.project_id, actorId = row.enabled_by;
  const path = await project(client, projectId, actorId);
  const recheck = () => checkFolder(options, path, folderName(projectId, row.id), row.storage);
  await recheck();
  const { rows, result } = await history(client, projectId);
  if (expectedRevision !== undefined) checkRevision(result, expectedRevision);
  let revision = result.revision;
  // Include terminal edits: a lost commit response or discard must not replay the same bytes.
  const known = new Set(rows.map(edit => edit.content_hash));
  const files: Observation[] = [];
  await withFolder(row.storage, async directory => {
    const names = await entries(directory);
    let remaining = importLimits.uploadBytes, slots = 4;
    for (const name of names.values()) {
      try { checkName(name); }
      catch (error) {
        if (!(error instanceof IntakeError)) throw error;
        files.push({ name, stamp: '', since: Date.now(), pending: false, error: error.message });
        continue;
      }
      const full = join(directory, name);
      const stat = await lstat(full, { bigint: true });
      const stamp = fingerprint(stat);
      const last = row.files.find(file => file.name === name && file.stamp === stamp);
      const file: Observation = last ?? { name, stamp, since: Date.now(), pending: true, error: null };
      files.push(file);
      const size = Number(stat.size);
      if (file.limitedAt !== undefined && file.limitedAt !== revision) file.pending = true;
      if (!file.pending || Date.now() - file.since < 10_000) continue;
      if (!size || size > importLimits.uploadBytes) {
        file.error = 'Save a nonempty model up to 256 MiB.';
        file.pending = false;
        continue;
      }
      if (!slots || size > remaining) continue;
      slots--;
      remaining -= size;
      try {
        await readStableFile(full, stamp, size, async (source, hash) => {
          if (known.has(hash) || (await client.query(
            'SELECT 1 FROM assets WHERE project_id=$1 AND content_hash=$2 LIMIT 1', [projectId, hash])).rowCount) return;
          const edits = await ingestProjectEdit(pool, options, {
            actorId, projectId, name, expectedRevision: revision, uploadKey: randomUUID(),
            stream: source.createReadStream({ start: 0, end: size - 1, autoClose: false }),
            verifySource: async (actualHash, actualSize) => {
              await recheck();
              if (actualHash !== hash || actualSize !== size || fingerprint(await lstat(full, { bigint: true })) !== stamp) {
                throw new IntakeError('File changed while saving. Wait for the next check.', 409);
              }
            },
          });
          revision = edits.revision;
          known.add(hash);
        });
        file.pending = false;
        file.error = null;
        delete file.limitedAt;
      } catch (error) {
        if (error instanceof IntakeError && error.status === 413) file.limitedAt = revision;
        else if (!(error instanceof InvalidMeshError || error instanceof Invalid3mfError)) throw error;
        file.pending = false;
        file.error = issue(error);
      }
    }
    await recheck();
  });
  await client.query('UPDATE project_workspaces SET checked_at=clock_timestamp(),files=$2,error=NULL WHERE id=$1',
    [row.id, JSON.stringify(files)]);
}

function locked<T>(pool: Pool, id: string, work: (client: PoolClient) => Promise<T>) {
  return limit(() => withLockedClient(pool, { id, namespace: 98422 }, work, () => {
    throw new IntakeError('The working folder is busy. Try again shortly.', 409);
  }));
}

async function refresh(pool: Pool, client: PoolClient, options: WorkspaceOptions, row: Workspace, expectedRevision?: number) {
  try { await scan(pool, client, options, row, expectedRevision); }
  catch (error) {
    await client.query('UPDATE project_workspaces SET checked_at=clock_timestamp(),error=$2 WHERE id=$1', [row.id, issue(error)]);
    throw error;
  }
}

export async function refreshWorkspaces(pool: Pool, options: WorkspaceOptions, log: FastifyInstance['log']) {
  if (!options.workspaceRoot) return;
  const { rows } = await pool.query<{ project_id: string; id: string }>(`SELECT project_id,id FROM project_workspaces
    ORDER BY checked_at ASC NULLS FIRST,project_id LIMIT 4`);
  for (const row of rows) {
    try {
      await locked(pool, row.project_id, async client => {
        const workspace = await current(client, row.project_id);
        if (workspace?.id === row.id) await refresh(pool, client, options, workspace);
      });
    } catch (error) { log.warn({ err: error, projectId: row.project_id }, 'Working folder check failed'); }
  }
}

export function registerWorkspaces(server: FastifyInstance, pool: Pool, auth: ReturnType<typeof createAuth>, options: WorkspaceOptions) {
  if (options.workspaceRoot) {
    let timer: NodeJS.Timeout;
    let running: Promise<void> | undefined;
    server.addHook('onReady', async () => {
      timer = setInterval(() => {
        running ??= refreshWorkspaces(pool, options, server.log)
          .catch(error => server.log.error({ err: error }, 'Working folder scheduler failed'))
          .finally(() => { running = undefined; });
      }, interval).unref();
    });
    server.addHook('onClose', async () => { clearInterval(timer); await running; });
  }

  async function operation(reply: FastifyReply, id: string, work: (client: PoolClient) => Promise<ProjectWorkspaceStatus>, write: boolean) {
    try {
      if (!isProjectId(id)) throw new IntakeError('Invalid project ID');
      if (write) return await locked(pool, id, work);
      const client = await pool.connect();
      try { return await work(client); } finally { client.release(); }
    } catch (error) {
      if (error instanceof IntakeError) return reply.code(error.status).send({ error: error.message });
      if (error instanceof Error && 'code' in error && error.code === 'EEXIST') {
        return reply.code(409).send({ error: 'A working file already exists. Nothing was replaced.' });
      }
      try { return libraryError(reply, error); }
      catch (failure) {
        server.log.error({ err: failure }, 'Working folder operation failed');
        return reply.code(503).send({ error: issue(failure) });
      }
    }
  }

  server.get<{ Params: { id: string } }>(base, { onRequest: auth.operatorOnly, schema: { params } }, (request, reply) =>
    operation(reply, request.params.id, async client => {
      const expected = request.headers['x-expected-operator'];
      if (expected !== undefined && expected !== auth.currentUser(request).id) {
        throw new IntakeError('The signed-in operator changed. Reload the page.', 403);
      }
      await project(client, request.params.id);
      return status(client, options, request.params.id, auth.currentUser(request).id);
    }, false));
  for (const action of ['enable', 'disconnect', 'copy', 'refresh']) {
    const required = ['expectedRevision', ...(action === 'enable' ? [] : ['folderId']),
      ...(action === 'copy' ? ['assetId', 'versionId'] : [])];
    server.post<{ Params: { id: string }; Body: Command }>(`${base}/${action}`, {
      onRequest: auth.operatorOnly, schema: { params, body: { type: 'object', additionalProperties: false, required,
        properties: { expectedRevision: revisionSchema, folderId: idSchema, assetId: idSchema, versionId: idSchema } } },
    }, (request, reply) => operation(reply, request.params.id, async client => {
      const actor = auth.currentUser(request).id, id = request.params.id;
      if (request.headers['x-expected-operator'] !== actor) throw new IntakeError('Reload to confirm the signed-in operator.', 403);
      const row = await current(client, id);
      if (action === 'enable') {
        if (row) throw new IntakeError('Working folder already enabled. Reload the project.', 409);
        await inTransaction(client, async () => {
          const path = await project(client, id, actor, true);
          checkRevision((await history(client, id)).result, request.body.expectedRevision);
          const folder = randomUUID();
          const storage = await createFolder(options, path, folderName(id, folder));
          await client.query('INSERT INTO project_workspaces(project_id,id,enabled_by,storage) VALUES ($1,$2,$3,$4)',
            [id, folder, actor, storage]);
        });
      } else {
        if (!row || row.id !== request.body.folderId) throw new IntakeError('Working folder changed. Reload the project.', 409);
        if (action === 'disconnect') {
          await inTransaction(client, async () => {
            await project(client, id, actor, true);
            checkRevision((await history(client, id)).result, request.body.expectedRevision);
            await client.query('DELETE FROM project_workspaces WHERE id=$1', [row.id]);
          });
        } else {
          if (actor !== row.enabled_by) throw new IntakeError('Only the operator who enabled this folder can copy or check files.', 403);
          if (action === 'copy') await inTransaction(client, () => copyFile(client, options, row, actor, request.body));
          else await refresh(pool, client, options, row, request.body.expectedRevision);
        }
      }
      return status(client, options, id, actor);
    }, true));
  }
}
