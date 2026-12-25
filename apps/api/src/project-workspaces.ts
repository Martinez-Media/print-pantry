import { randomUUID } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { isProjectId, projectIdPattern, type ProjectWorkspaceStatus } from '@print-pantry/contracts';
import { inTransaction, withLockedClient } from '@print-pantry/db';
import { Invalid3mfError } from '@print-pantry/indexer';
import type { createAuth } from './auth.js';
import { libraryError } from './catalog.js';
import { clientPath, fileVariant, openManagedFile } from './files.js';
import { importLimits, IntakeError, pathKey, portablePath, validatePlanPaths } from './import-storage.js';
import { InvalidMeshError } from './mesh-preview.js';
import { createPreviewLimiter } from './preview-limit.js';
import { idSchema, revisionSchema } from './print-core.js';
import { checkRevision, history, ingestProjectEdit, project } from './project-edits.js';
import { checkFolder, checkName, copyVerified, createFolder, entries, fingerprint, folderName, readStableFile,
  ignoredWorkspaceEntry, withFolder, withSubfolder, workspacePrefix, type FolderStorage, type WorkspaceOptions } from './workspace-storage.js';

type Observation = {
  name: string; stamp: string; since: number; pending: boolean; error: string | null;
  limitedAt?: number;
};
type Workspace = {
  project_id: string; id: string; enabled_by: string; storage: FolderStorage;
  files: Observation[]; checked_at: Date | null; error: string | null;
};
type Source = { assetId: string; versionId: string };
type Command = { expectedRevision: number; folderId?: string; layout?: 'flat' | 'tree'; sources?: Source[] };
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
    id: row.id, owner: row.enabled_by === actor, layout: row.storage.layout ?? 'flat',
    relativePath: configured && !row.error && row.enabled_by === actor ? name : null, clientPath: clientPath(prefix, name),
    checkedAt: row.checked_at?.toISOString() ?? null, error: row.error,
    files: row.files.map(file => ({ name: file.name, pending: file.pending, error: file.error,
      clientPath: file.error || file.pending ? null : clientPath(prefix, `${name}/${file.name}`) })),
  } : null };
}

// Resolve collisions against the whole project so separate copies and batch retries agree.
async function flatNames(client: PoolClient, projectId: string) {
  const { rows } = await client.query<{ id: string; name: string; project_relative_path: string }>(
    `SELECT id,name,project_relative_path FROM assets WHERE project_id=$1 AND storage_kind='managed'
      AND kind IN ('mesh','source') ORDER BY project_relative_path,id`, [projectId]);
  const used = new Set<string>(), duplicates = new Set<string>();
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
    WHERE a.project_id=$1 AND a.storage_kind='managed' AND a.kind IN ('mesh','source')
      AND a.missing_at IS NULL AND v.missing_at IS NULL AND v.content_hash=a.content_hash
      AND v.size_bytes=a.size_bytes ORDER BY a.project_relative_path,a.id FOR SHARE OF a,v`,
  [projectId, sources.map(s => s.assetId), sources.map(s => s.versionId)]);
  if (rows.length !== sources.length || new Set(sources.map(s => s.assetId.toLowerCase())).size !== sources.length) {
    throw new IntakeError('File version changed or unavailable. Reload the project.', 409);
  }
  const names = tree ? undefined : await flatNames(client, projectId);
  const plan = rows.map(file => {
    const size = Number(file.size_bytes);
    if (size <= 0 || size > importLimits.uploadBytes) throw new IntakeError('Choose nonempty models up to 256 MiB each.', 413);
    const name = names?.get(file.id) ?? file.name;
    checkName(name);
    const dest = tree ? portablePath(file.project_relative_path) : name;
    if (basename(dest) !== name || dest.split('/').some(ignoredWorkspaceEntry)) {
      throw new IntakeError('Unsupported workspace path. Choose one folder instead.', 422);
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
      throw new IntakeError('Limit the workspace to 50 models, 150 entries and 1 GiB per copy.', 413);
    }
    const files = row.files.filter(entry => names.has(pathKey(entry.name)));
    for (const item of missing) {
      const source = await openManagedFile(options.managedRoot, item.file);
      try {
        const stamp = await withSubfolder(row.storage, root, item.path.split('/').slice(0, -1), true,
          (directory, handle, verify) => copyVerified(directory, handle, basename(item.path), source, item.size,
            item.file.content_hash, async () => { await recheck(); await verify(); }));
        files.push({ name: item.path, stamp, since: Date.now(), pending: false, error: null });
      } finally { await source.close(); }
    }
    await recheck();
    await client.query('UPDATE project_workspaces SET files=$2 WHERE id=$1', [row.id, JSON.stringify(files)]);
    return missing.length;
  });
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
  await withFolder(row.storage, async (_, root) => {
    const { names } = await entries(row.storage, root);
    let remaining = importLimits.uploadBytes, slots = 4;
    async function observe(name: string, directory: string, verify: () => Promise<void>) {
      const full = join(directory, basename(name));
      const stat = await lstat(full, { bigint: true });
      const stamp = fingerprint(stat);
      if (!/\.(stl|3mf)$/i.test(name)) {
        files.push({ name, stamp, since: Date.now(), pending: false, error: null });
        return;
      }
      const last = row.files.find(file => file.name === name && file.stamp === stamp);
      const file: Observation = last ?? { name, stamp, since: Date.now(), pending: true, error: null };
      files.push(file);
      const size = Number(stat.size);
      if (file.limitedAt !== undefined && file.limitedAt !== revision) file.pending = true;
      if (!file.pending || Date.now() - file.since < 10_000) return;
      if (!size || size > importLimits.uploadBytes) {
        file.error = 'Save a nonempty model up to 256 MiB.';
        file.pending = false;
        return;
      }
      if (!slots || size > remaining) return;
      slots--;
      remaining -= size;
      try {
        await readStableFile(full, stamp, size, async (source, hash) => {
          if (known.has(hash) || (await client.query(
            'SELECT 1 FROM assets WHERE project_id=$1 AND content_hash=$2 LIMIT 1', [projectId, hash])).rowCount) return;
          const edits = await ingestProjectEdit(pool, options, {
            actorId, projectId, name: basename(name), expectedRevision: revision, uploadKey: randomUUID(),
            stream: source.createReadStream({ start: 0, end: size - 1, autoClose: false }),
            verifySource: async (actualHash, actualSize) => {
              await recheck();
              await verify();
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
    for (const name of names.values()) {
      try { checkName(basename(name)); portablePath(name); }
      catch (error) {
        if (!(error instanceof IntakeError)) throw error;
        files.push({ name, stamp: '', since: Date.now(), pending: false, error: error.message });
        continue;
      }
      await withSubfolder(row.storage, root, name.split('/').slice(0, -1), false,
        (directory, _, verify) => observe(name, directory, verify));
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
  for (const action of ['enable', 'reset', 'disconnect', 'copy', 'copy-files', 'refresh']) {
    const required = ['expectedRevision', ...(action === 'enable' ? [] : ['folderId']),
      ...(action === 'copy' ? ['assetId', 'versionId'] : []), ...(action === 'copy-files' ? ['sources'] : [])];
    const creating = action === 'enable' || action === 'reset';
    server.post<{ Params: { id: string }; Body: Command & Source }>(`${base}/${action}`, {
      onRequest: auth.operatorOnly, schema: { params, body: { type: 'object', additionalProperties: false, required,
        properties: { expectedRevision: revisionSchema, ...(action !== 'enable' && { folderId: idSchema }),
          ...(action === 'copy' && { assetId: idSchema, versionId: idSchema }),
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
        throw new IntakeError('Only the operator who enabled this folder can copy, reset or check files.', 403);
      }
      if (action === 'refresh' && row) {
        await refresh(pool, client, options, row, body.expectedRevision);
        return status(client, options, id, actor);
      }
      return inTransaction(client, async () => {
        const path = await project(client, id, actor, true);
        checkRevision((await history(client, id)).result, body.expectedRevision);
        const layout = creating ? body.layout ?? 'flat' : row.storage.layout ?? 'flat';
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
