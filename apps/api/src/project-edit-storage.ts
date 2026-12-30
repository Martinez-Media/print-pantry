import type { Stats } from 'node:fs';
import { lstat, opendir, realpath, rmdir, unlink } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { PoolClient } from 'pg';
import { inspectThreeMfKind } from '@print-pantry/indexer';
import { openLibraryFile } from './files.js';
import { IntakeError, storageKey, validateStorage, type ImportStorage } from './import-storage.js';
import { binaryStlCount, readStlGeometry } from './mesh-preview.js';

export type EditOptions = { root?: string; managedRoot?: string; importStorage?: ImportStorage };
const editDirectory = (projectId: string, id: string) => `project-edits/${projectId}/${id}`;
export const draftPath = (projectId: string, id: string) => `${editDirectory(projectId, id)}/original`;
export const publishedPath = (projectId: string, id: string, name: string) =>
  storageKey(`${editDirectory(projectId, id)}/${name}`);

export async function removeUnregisteredDraft(file: string, owned: Stats) {
  const directory = dirname(file);
  const current = await lstat(directory);
  if (current.ino !== owned.ino || current.dev !== owned.dev || !current.isDirectory() || await realpath(directory) !== directory) {
    throw new IntakeError('Draft storage changed during upload. Check the intake mount.', 409);
  }
  await unlink(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  await rmdir(directory);
}

export async function checkEditDirectory(root: string, path: string) {
  const directory = join(root, dirname(path));
  if (await realpath(directory) !== directory) throw new IntakeError('Unsafe published edit directory.', 409);
  let present = false;
  for await (const entry of await opendir(directory)) {
    if (!entry.isFile() || entry.name !== basename(path)) throw new IntakeError('Unexpected entry in published edit directory.', 409);
    present = true;
  }
  return present;
}

export async function editStorage(options: EditOptions, projectPath: string, expected?: unknown) {
  const storage = options.importStorage;
  if (!storage || !options.managedRoot || resolve(storage.managedRoot) !== resolve(options.managedRoot)) {
    throw new IntakeError('Configure matching managed and intake storage before editing projects.', 503);
  }
  const { intake, managed } = await validateStorage(storage, options.root);
  const directory = join(managed.path, storageKey(projectPath));
  const stats = await lstat(directory, { bigint: true });
  if (!stats.isDirectory() || await realpath(directory) !== directory) {
    throw new IntakeError('The managed project directory is unavailable or unsafe.', 409);
  }
  const identity = { intake, managed, projectPath, dev: String(stats.dev), ino: String(stats.ino) };
  if (expected !== undefined && !isDeepStrictEqual(identity, expected)) {
    throw new IntakeError('Project storage changed. Restore the original mounts before continuing.', 409);
  }
  return identity;
}

export async function inspectDraft(root: string, path: string, name: string) {
  const { handle, stats } = await openLibraryFile(root, path);
  try {
    if (/\.3mf$/i.test(name)) {
      await inspectThreeMfKind(handle);
    } else if (/\.stl$/i.test(name)) {
      const header = Buffer.alloc(84);
      const { bytesRead } = await handle.read(header, 0, header.length, 0);
      if (!binaryStlCount(header.subarray(0, bytesRead), stats.size)) await readStlGeometry(handle, stats.size);
    }
    return Math.trunc(stats.mtimeMs);
  } finally { await handle.close(); }
}

export async function assertRestorable(client: Pick<PoolClient, 'query'>, projectIds: string[]) {
  const active = await client.query<{ project_id: string }>(
    'SELECT project_id FROM project_workspaces WHERE project_id=ANY($1::bigint[]) LIMIT 1', [projectIds]);
  if (active.rowCount) throw new IntakeError(`Disconnect the working folder for project ${active.rows[0].project_id} before restoring.`, 409);
  const { rows } = await client.query<{ project_id: string; published_at: Date | null }>(
    `SELECT project_id,published_at FROM project_edits WHERE project_id=ANY($1::bigint[]) AND discarded_at IS NULL
     UNION ALL SELECT project_id,published_at FROM project_snapshots WHERE project_id=ANY($1::bigint[]) AND discarded_at IS NULL
     ORDER BY published_at NULLS LAST LIMIT 1`, [projectIds]);
  if (rows.length) throw new IntakeError(rows[0].published_at
    ? `Project ${rows[0].project_id} has published edits. Restoring the import would orphan those files; restore is blocked.`
    : `Project ${rows[0].project_id} has private drafts. Discard them before restoring the import.`, 409);
  // Cancellation keeps the request's generated STL pinned outside the original tree.
  const generated = await client.query<{ project_id: string }>(
    'SELECT project_id FROM print_requests WHERE project_id=ANY($1::bigint[]) AND customization IS NOT NULL LIMIT 1', [projectIds]);
  if (generated.rowCount) throw new IntakeError(
    `Project ${generated.rows[0].project_id} has a customized print request. Its generated file must stay in managed storage, even after cancellation.`, 409);
}
