import { randomUUID } from 'node:crypto';
import type { Stats } from 'node:fs';
import { lstat, mkdir } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import { Readable } from 'node:stream';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { comparePaths, isProjectId, managedManifestPath, projectIdPattern, type ProjectWorkspaceStatus, type WorkspaceChange } from '@print-pantry/contracts';
import { inTransaction, withLockedClient } from '@print-pantry/db';
import { Invalid3mfError } from '@print-pantry/indexer';
import type { createAuth } from './auth.js';
import { libraryError } from './catalog.js';
import { clientPath, fileVariant, openManagedFile } from './files.js';
import { importLimits, IntakeError, pathKey, projectDestinationKey, safeDirectory, storeStream, validatePlanPaths } from './import-storage.js';
import { InvalidMeshError } from './mesh-preview.js';
import { createPreviewLimiter } from './preview-limit.js';
import { idSchema, revisionSchema } from './print-core.js';
import { checkRevision, history, project } from './project-edits.js';
import { draftPath, editStorage, inspectDraft, removeUnregisteredDraft } from './project-edit-storage.js';
import { currentEditableVersions, snapshotTree, type SnapshotChange, type Version } from './project-snapshots.js';
import { syncDirectoryChain } from './publication-storage.js';
import { checkFolder, checkName, copyVerified, createFolder, entries, fingerprint, folderName, readStableFile,
  ignoredWorkspaceEntry, withFolder, withSubfolder, workspacePrefix, type FolderStorage, type WorkspaceOptions } from './workspace-storage.js';

type Observation = {
  name: string; stamp: string; error: string | null;
  // Older workspaces only recorded the local name and stat fingerprint.
  path?: string; hash?: string; size?: number; change?: WorkspaceChange | null; baseId?: string | null;
};
type Workspace = {
  project_id: string; id: string; enabled_by: string; storage: FolderStorage;
  files: Observation[]; checked_at: Date | null; error: string | null; review_id: string | null;
};
type Source = { assetId: string; versionId: string };
type Command = { expectedRevision: number; folderId?: string; layout?: 'flat' | 'tree'; sources?: Source[];
  reviewId?: string; names?: string[] };
const base = '/catalog/projects/:id/workspace';
const params = { type: 'object', required: ['id'], properties: { id: { type: 'string', pattern: projectIdPattern } } };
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
    AS revision FROM (SELECT published_at,discarded_at FROM project_edits WHERE project_id=$1
      UNION ALL SELECT published_at,discarded_at FROM project_snapshots WHERE project_id=$1) edits`, [projectId]);
  return { configured, revision: rows[0].revision, folder: row ? {
    id: row.id, owner: row.enabled_by === actor, layout: row.storage.layout ?? 'flat',
    relativePath: configured && !row.error && row.enabled_by === actor ? name : null, clientPath: clientPath(prefix, name),
    checkedAt: row.review_id ? row.checked_at?.toISOString() ?? null : null, error: row.error,
    reviewId: row.error ? null : row.review_id,
    files: row.files.filter(file => row.review_id || file.stamp || file.error).map(file => ({
      name: file.name, path: file.path ?? file.name, change: row.review_id ? file.change ?? null : null,
      error: file.error, clientPath: file.error || !file.stamp ? null : clientPath(prefix, `${name}/${file.name}`) })),
  } : null };
}

// Resolve collisions against the whole project so separate copies and batch retries agree.
function flatNames(versions: Version[]) {
  const rows = versions.map(file => ({ id: file.assetId, name: basename(file.path), project_relative_path: file.path }))
    .sort((a, b) => comparePaths(a.project_relative_path, b.project_relative_path));
  const used = new Set<string>([managedManifestPath]), duplicates = new Set<string>();
  for (const file of rows) {
    const key = pathKey(file.name);
    if (used.has(key)) duplicates.add(key);
    used.add(key);
  }
  const names = new Map<string, string>();
  for (const file of rows) {
    if (!duplicates.has(pathKey(file.name))) continue;
    const ext = extname(file.name);
    const variant = fileVariant(file.project_relative_path)?.replaceAll('/', ' - ');
    const stem = file.name.slice(0, -ext.length);
    let name: string, index = 1;
    do {
      const label = variant ? `${variant}${index > 1 ? ` ${index}` : ''}` : index;
      name = `${stem} (${label})${ext}`;
      index++;
    } while (used.has(pathKey(name)));
    used.add(pathKey(name));
    names.set(file.id, name);
  }
  return names;
}

async function copyPlan(client: PoolClient, projectId: string, sources: Source[], tree: boolean) {
  const { rows } = await client.query<{
    id: string; name: string; project_relative_path: string; relative_path: string; size_bytes: string; mtime_ms: string; content_hash: string;
  }>(`SELECT a.id,a.name,a.project_relative_path,a.relative_path,a.size_bytes,a.mtime_ms,v.content_hash FROM assets a
    JOIN asset_versions v ON v.id=a.current_version_id AND v.asset_id=a.id
    JOIN unnest($2::uuid[], $3::uuid[]) AS s(asset_id,version_id) ON a.id=s.asset_id AND v.id=s.version_id
    WHERE a.project_id=$1 AND a.storage_kind='managed' AND a.retired_at IS NULL
      AND a.missing_at IS NULL AND v.missing_at IS NULL AND v.content_hash=a.content_hash
      AND v.size_bytes=a.size_bytes ORDER BY a.project_relative_path,a.id FOR SHARE OF a,v`,
  [projectId, sources.map(s => s.assetId), sources.map(s => s.versionId)]);
  if (rows.length !== sources.length || new Set(sources.map(s => s.assetId.toLowerCase())).size !== sources.length) {
    throw new IntakeError('File version changed or unavailable. Reload the project.', 409);
  }
  const names = tree ? undefined : flatNames(await currentEditableVersions(client, projectId));
  const plan = rows.map(file => {
    const size = Number(file.size_bytes);
    if (size > importLimits.uploadBytes) throw new IntakeError('Choose files up to 256 MiB each.', 413);
    const name = names?.get(file.id) ?? file.name;
    checkName(name);
    if (!tree) projectDestinationKey(file.project_relative_path);
    const dest = tree ? file.project_relative_path : name;
    if (basename(dest) !== name || dest.split('/').some(ignoredWorkspaceEntry)) {
      throw new IntakeError('Unsupported workspace path. Leave out hidden, backup and temporary files.', 422);
    }
    return { file, size, path: dest, include: true };
  });
  validatePlanPaths(plan);
  return plan;
}

async function copyFiles(client: PoolClient, options: WorkspaceOptions, row: Workspace, path: string,
  plan: Awaited<ReturnType<typeof copyPlan>>, batch: boolean) {
  const recheck = () => checkFolder(options, path, folderName(row.project_id, row.id), row.storage);
  await recheck();
  return withFolder(row.storage, async (_, root) => {
    const { paths, names, folders } = await entries(row.storage, root);
    const missing = plan.filter(item => {
      const key = pathKey(item.path);
      if (!paths.has(key)) return true;
      if (batch && names.get(key) === item.path) return false;
      throw new IntakeError('A working file with this name already exists. Nothing was replaced.', 409);
    });
    for (const item of missing) {
      const parts = item.path.split('/');
      for (let i = 1; i < parts.length; i++) {
        const part = parts.slice(0, i).join('/'), key = pathKey(part);
        if (paths.has(key) && (!folders.has(key) || paths.get(key) !== part)) {
          throw new IntakeError('A workspace folder conflicts with an existing path.', 409);
        }
        paths.set(key, part);
        folders.add(key);
      }
    }
    if (names.size + missing.length > importLimits.uploads || paths.size + missing.length > 150 ||
        missing.reduce((sum, item) => sum + item.size, 0) > importLimits.totalBytes) {
      throw new IntakeError('Limit the workspace to 50 files, 150 entries and 1 GiB per copy.', 413);
    }
    const files = row.files.filter(entry => !missing.some(item => pathKey(item.path) === pathKey(entry.name)));
    for (const item of missing) {
      const source = await openManagedFile(options.managedRoot, item.file);
      try {
        const stamp = await withSubfolder(row.storage, root, item.path.split('/').slice(0, -1), true,
          (directory, handle, verify) => copyVerified(directory, handle, basename(item.path), source, item.size,
            item.file.content_hash, async () => { await recheck(); await verify(); }));
        files.push({ name: item.path, path: item.file.project_relative_path, stamp, hash: item.file.content_hash,
          size: item.size, error: null });
      } finally { await source.close(); }
    }
    await recheck();
    await client.query('UPDATE project_workspaces SET files=$2,review_id=NULL,checked_at=NULL,error=NULL WHERE id=$1', [row.id, JSON.stringify(files)]);
    return missing.length;
  });
}

function issue(error: unknown) {
  if (error instanceof IntakeError || error instanceof InvalidMeshError) return error.message;
  if (error instanceof Invalid3mfError) return 'Incomplete or invalid 3MF. Save the full project again.';
  return 'Working folder unavailable or changed. Check storage and try again.';
}

async function scan(client: PoolClient, options: WorkspaceOptions, row: Workspace, path: string) {
  const versions = await currentEditableVersions(client, row.project_id);
  const tree = row.storage.layout === 'tree';
  const flat = tree ? undefined : flatNames(versions);
  const mapped = new Map(versions.map(v => [tree ? v.path : flat?.get(v.assetId) ?? basename(v.path), v.path]));
  const byPath = new Map(versions.map(v => [v.path, v]));
  const tracked = new Map(row.files.map(file => [file.name, file]));
  const files: Observation[] = [];
  const recheck = () => checkFolder(options, path, folderName(row.project_id, row.id), row.storage);
  await recheck();
  await withFolder(row.storage, async (_, root) => {
    const { names } = await entries(row.storage, root);
    // An omitted file in a partial checkout is not a deletion.
    const all = new Set([...tracked.keys(), ...names.values()]);
    for (const name of [...all].sort(comparePaths)) {
      const last = tracked.get(name);
      const target = last?.path ?? mapped.get(name) ?? name;
      const original = byPath.get(target);
      if (names.get(pathKey(name)) !== name) {
        if (original) files.push({ name, path: target, stamp: '', error: null, change: 'removed', baseId: original.versionId });
        continue;
      }
      const file: Observation = { name, path: target, stamp: '', error: null, baseId: original?.versionId ?? null };
      files.push(file);
      try {
        checkName(basename(name));
        projectDestinationKey(target);
      } catch (error) {
        if (!(error instanceof IntakeError)) throw error;
        file.error = issue(error);
        continue;
      }
      await withSubfolder(row.storage, root, name.split('/').slice(0, -1), false, async (directory, _, verify) => {
        const full = join(directory, basename(name));
        const stat = await lstat(full, { bigint: true });
        file.stamp = fingerprint(stat);
        file.size = Number(stat.size);
        if (file.size > importLimits.uploadBytes) {
          file.error = 'Choose a file up to 256 MiB.';
          return;
        }
        if (last?.stamp === file.stamp && last.hash) file.hash = last.hash;
        else await readStableFile(full, file.stamp, file.size, async (_, hash) => { file.hash = hash; });
        await verify();
        file.change = !original ? 'added' : original.hash === file.hash ? null : 'modified';
      });
    }
    await recheck();
  });
  await client.query('UPDATE project_workspaces SET checked_at=clock_timestamp(),files=$2,review_id=$3,error=NULL WHERE id=$1',
    [row.id, JSON.stringify(files), randomUUID()]);
}

const stale = () => new IntakeError('Files changed since review. Refresh changes and select files again.', 409);

async function save(client: PoolClient, options: WorkspaceOptions, row: Workspace, body: Command) {
  const id = row.project_id;
  if (row.error || !row.review_id || row.review_id !== body.reviewId || !body.names?.length) throw stale();
  const selected = row.files.filter(file => body.names?.includes(file.name));
  if (selected.length !== body.names.length) throw stale();
  const { intake } = row.storage.edits;
  const staged: { path: string; owned: Stats }[] = [];
  let committing = false;
  try {
    await inTransaction(client, async () => {
      const path = await project(client, id, row.enabled_by, true);
      const { result, bytes, count } = await history(client, id);
      checkRevision(result, body.expectedRevision);
      if (result.snapshots.some(snapshot => !snapshot.publishedAt)) {
        throw new IntakeError('Publish or discard the pending snapshot before saving another.', 409);
      }
      if (count >= importLimits.files || selected.reduce((total, file) => total + (file.size ?? 0), bytes) > importLimits.totalBytes) {
        throw new IntakeError('Project edit history limit reached. Select fewer or smaller files.', 413);
      }
      const base = await currentEditableVersions(client, id);
      const changes: SnapshotChange[] = [];
      const recheck = () => checkFolder(options, path, folderName(id, row.id), row.storage);
      await recheck();
      await withFolder(row.storage, async (_, root) => {
        for (const file of selected) {
          const { name, path: target, stamp, size, change } = file;
          if (!target || !change || file.error || file.baseId !== (base.find(v => v.path === target)?.versionId ?? null)) throw stale();
          if (change === 'removed') {
            changes.push({ path: target, change, file: null });
            continue;
          }
          if (!file.hash || size === undefined) throw stale();
          await withSubfolder(row.storage, root, name.split('/').slice(0, -1), false, async (directory, _, verify) => {
            const full = join(directory, basename(name));
            const assetId = randomUUID();
            const key = draftPath(id, assetId);
            await safeDirectory(intake.path, `project-edits/${id}`);
            const dir = join(intake.path, dirname(key));
            await mkdir(dir, { mode: 0o700 });
            staged.push({ path: join(intake.path, key), owned: await lstat(dir) });
            await readStableFile(full, stamp, size, async (source, hash) => {
              if (hash !== file.hash) throw stale();
              const stream = size ? source.createReadStream({ start: 0, end: size - 1, autoClose: false }) : Readable.from([]);
              const stored = await storeStream(stream, intake.path, key, size);
              if (hash !== stored.hash || size !== stored.size) throw stale();
              const mtime = await inspectDraft(intake.path, key, name);
              await syncDirectoryChain(intake.path, dirname(key));
              changes.push({ path: target, change, file: { assetId, versionId: randomUUID(), size, hash, mtime } });
            });
            await verify();
          });
        }
        const { paths } = await entries(row.storage, root);
        for (const file of selected) {
          const present = paths.get(pathKey(file.name));
          if (file.change === 'removed') {
            if (present && (present === file.name || !selected.some(item => item.name === present && item.change === 'added'))) throw stale();
          } else {
            if (present !== file.name) throw stale();
            await withSubfolder(row.storage, root, present.split('/').slice(0, -1), false, async directory => {
              if (fingerprint(await lstat(join(directory, basename(present)), { bigint: true })) !== file.stamp) throw stale();
            });
          }
        }
        await recheck();
      });
      if (new Set(changes.map(item => item.path)).size !== changes.length) throw stale();
      snapshotTree(base, changes);
      await client.query(`INSERT INTO project_snapshots (id,project_id,base,changes,storage,created_by)
        VALUES ($1,$2,$3,$4,$5,$6)`, [randomUUID(), id, JSON.stringify(base), JSON.stringify(changes), row.storage.edits, row.enabled_by]);
      await client.query('UPDATE project_workspaces SET review_id=NULL WHERE id=$1', [row.id]);
      committing = true;
    });
  } finally {
    // An uncertain COMMIT may already reference these private bytes.
    if (!committing && staged.length) {
      await editStorage(options, row.storage.edits.projectPath, row.storage.edits);
      for (const item of staged) await removeUnregisteredDraft(item.path, item.owned);
    }
  }
}

function locked<T>(pool: Pool, id: string, work: (client: PoolClient) => Promise<T>) {
  return limit(() => withLockedClient(pool, { id, namespace: 98422 }, work, () => {
    throw new IntakeError('The working folder is busy. Try again shortly.', 409);
  }));
}

async function refresh(client: PoolClient, options: WorkspaceOptions, row: Workspace, expectedRevision: number) {
  try {
    await inTransaction(client, async () => {
      const path = await project(client, row.project_id, row.enabled_by, true);
      checkRevision((await history(client, row.project_id)).result, expectedRevision);
      await scan(client, options, row, path);
    });
  }
  catch (error) {
    await client.query('UPDATE project_workspaces SET review_id=NULL,error=$2 WHERE id=$1', [row.id, issue(error)]);
    throw error;
  }
}

export function registerWorkspaces(server: FastifyInstance, pool: Pool, auth: ReturnType<typeof createAuth>, options: WorkspaceOptions) {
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
  for (const action of ['enable', 'reset', 'disconnect', 'copy', 'copy-files', 'refresh', 'save']) {
    const required = ['expectedRevision', ...(action === 'enable' ? [] : ['folderId']),
      ...(action === 'save' ? ['reviewId', 'names'] : []),
      ...(action === 'copy' ? ['assetId', 'versionId'] : []), ...(action === 'copy-files' ? ['sources'] : [])];
    const creating = action === 'enable' || action === 'reset';
    server.post<{ Params: { id: string }; Body: Command & Source }>(`${base}/${action}`, {
      onRequest: auth.operatorOnly, schema: { params, body: { type: 'object', additionalProperties: false, required,
        properties: { expectedRevision: revisionSchema, ...(action !== 'enable' && { folderId: idSchema }),
          ...(action === 'copy' && { assetId: idSchema, versionId: idSchema }),
          ...(action === 'save' && { reviewId: idSchema, names: { type: 'array', minItems: 1, maxItems: importLimits.uploads,
            uniqueItems: true, items: { type: 'string', minLength: 1, maxLength: 700 } } }),
          ...(creating && { layout: { type: 'string', enum: ['flat', 'tree'] } }),
          ...((creating || action === 'copy-files') && { sources: { type: 'array', minItems: 1, maxItems: importLimits.uploads,
            items: { type: 'object', additionalProperties: false, required: ['assetId', 'versionId'],
              properties: { assetId: idSchema, versionId: idSchema } } } }),
        } } },
    }, (request, reply) => operation(reply, request.params.id, async client => {
      const actor = auth.currentUser(request).id, id = request.params.id;
      if (request.headers['x-expected-operator'] !== actor) throw new IntakeError('Reload to confirm the signed-in operator.', 403);
      const row = await current(client, id), body = request.body;
      if (action === 'enable' && row) throw new IntakeError('Working folder already enabled. Reload the project.', 409);
      if (action !== 'enable' && (!row || row.id !== body.folderId)) {
        throw new IntakeError('Working folder changed. Reload the project.', 409);
      }
      if (row && action !== 'disconnect' && actor !== row.enabled_by) {
        throw new IntakeError('Only the workspace owner can copy, reset, refresh or save files.', 403);
      }
      if (action === 'refresh' && row) {
        await refresh(client, options, row, body.expectedRevision);
        return status(client, options, id, actor);
      }
      if (action === 'save' && row) {
        await save(client, options, row, body);
        return status(client, options, id, actor);
      }
      return inTransaction(client, async () => {
        const path = await project(client, id, actor, true);
        checkRevision((await history(client, id)).result, body.expectedRevision);
        const layout = creating ? body.layout ?? 'tree' : row.storage.layout ?? 'flat';
        const sources = action === 'copy' ? [body] : body.sources;
        const plan = sources && await copyPlan(client, id, sources, layout === 'tree');
        if (action === 'disconnect' || action === 'reset') {
          await client.query('DELETE FROM project_workspaces WHERE project_id=$1 AND id=$2', [id, body.folderId]);
        }
        if (creating) {
          const folder = randomUUID();
          const storage = await createFolder(options, path, folderName(id, folder));
          await client.query('INSERT INTO project_workspaces(project_id,id,enabled_by,storage) VALUES ($1,$2,$3,$4)',
            [id, folder, actor, { ...storage, layout }]);
        }
        const copied = plan && await copyFiles(client, options, await current(client, id), path, plan, action !== 'copy');
        return { ...await status(client, options, id, actor), copied };
      });
    }, true));
  }
}
