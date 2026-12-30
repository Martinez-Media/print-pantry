import { lstat } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { PoolClient } from 'pg';
import { isManagedManifestPath, type ProjectSnapshot, type WorkspaceChange } from '@print-pantry/contracts';
import { classifyLibraryExtension } from '@print-pantry/indexer';
import { openManagedFile } from './files.js';
import { IntakeError, storageKey, validatePlanPaths } from './import-storage.js';
import { putVerifiedFile } from './library-publication.js';
import { draftPath, editStorage, type EditOptions } from './project-edit-storage.js';

export type Version = { path: string; assetId: string; versionId: string; hash: string };
export type SnapshotChange = { path: string; change: WorkspaceChange; file: null | {
  assetId: string; versionId: string; hash: string; size: number; mtime: number;
} };
type SnapshotRow = {
  id: string; project_id: string; base: Version[]; changes: SnapshotChange[];
  storage: Awaited<ReturnType<typeof editStorage>>;
  created_at: Date; published_at: Date | null; discarded_at: Date | null;
};

export async function currentEditableVersions(client: PoolClient, id: string) {
  const { rows } = await client.query<Version & { unavailable: boolean }>(
    `SELECT a.project_relative_path AS path,a.id AS "assetId",a.current_version_id AS "versionId",a.content_hash AS hash,
            (a.missing_at IS NOT NULL OR v.id IS NULL OR v.missing_at IS NOT NULL OR a.content_hash IS NULL
             OR v.content_hash<>a.content_hash OR v.size_bytes<>a.size_bytes) AS unavailable
     FROM assets a LEFT JOIN asset_versions v ON v.id=a.current_version_id AND v.asset_id=a.id
     WHERE a.project_id=$1 AND a.storage_kind='managed' AND a.retired_at IS NULL ORDER BY a.id`, [id]);
  if (rows.some(row => row.unavailable)) throw new IntakeError('A project file is unavailable. Check the library first.', 409);
  return rows.filter(row => !isManagedManifestPath(row.path))
    .map(({ path, assetId, versionId, hash }) => ({ path, assetId, versionId, hash }));
}

// A snapshot stores version references, not a second copy of every unchanged dependency.
export function snapshotTree(base: Version[], changes: SnapshotChange[]) {
  const tree = new Map(base.map(file => [file.path, file]));
  if (tree.size !== base.length) throw new IntakeError('Duplicate catalog paths. Resolve the file names before saving.', 409);
  for (const { path, file } of changes) {
    if (file) tree.set(path, { path, assetId: file.assetId, versionId: file.versionId, hash: file.hash });
    else tree.delete(path);
  }
  validatePlanPaths([...tree.keys()].map(path => ({ path, include: true })));
  return tree;
}

export async function snapshotHistory(client: PoolClient, projectId: string) {
  const { rows } = await client.query<Pick<SnapshotRow, 'id' | 'created_at' | 'published_at' | 'discarded_at' | 'changes'> & { count: number }>(
    `SELECT id,created_at,published_at,discarded_at,changes,jsonb_array_length(base) AS count
     FROM project_snapshots WHERE project_id=$1 ORDER BY created_at DESC,id`, [projectId]);
  const snapshots: ProjectSnapshot[] = [];
  let bytes = 0;
  for (const row of rows) {
    for (const { file } of row.changes) bytes += file?.size ?? 0;
    if (row.discarded_at) continue;
    snapshots.push({
      id: row.id, createdAt: row.created_at.toISOString(), publishedAt: row.published_at?.toISOString() ?? null,
      fileCount: row.changes.reduce((count, item) => count + (item.change === 'added' ? 1 : item.change === 'removed' ? -1 : 0), row.count),
      changes: row.changes.map(({ path, change, file }) => ({
        path, change, downloadUrl: !file ? null : row.published_at
          ? `/api/catalog/assets/${file.assetId}/download?versionId=${file.versionId}`
          : `/api/catalog/projects/${projectId}/edits/${row.id}/files/${file.assetId}`,
      })),
    });
  }
  return { snapshots, bytes, count: rows.length, revision: rows.length + rows.filter(row => row.published_at || row.discarded_at).length };
}

export async function findSnapshot(client: Pick<PoolClient, 'query'>, projectId: string, id: string) {
  return (await client.query<SnapshotRow>('SELECT * FROM project_snapshots WHERE project_id=$1 AND id=$2', [projectId, id])).rows[0];
}

export function openSnapshotFile(root: string, projectId: string, file: NonNullable<SnapshotChange['file']>) {
  return openManagedFile(root, { relative_path: draftPath(projectId, file.assetId), size_bytes: file.size,
    mtime_ms: file.mtime, content_hash: file.hash });
}

export async function publishSnapshot(client: PoolClient, options: EditOptions, path: string, draft: SnapshotRow, actor: string) {
  const { project_id: id, base, changes } = draft;
  if (!isDeepStrictEqual(base, await currentEditableVersions(client, id))) {
    throw new IntakeError('The library changed since this draft. Review the latest project and save a fresh snapshot.', 409);
  }
  const { intake, managed } = await editStorage(options, path, draft.storage);
  const previous = new Map(base.map(version => [version.path, version]));
  for (const change of changes) {
    const old = previous.get(change.path);
    // Keep old assets and their versions addressable by already-pinned requests.
    if (old) await client.query('UPDATE assets SET retired_at=now() WHERE id=$1 AND project_id=$2', [old.assetId, id]);
    const { file } = change;
    if (!file) continue;
    const destination = storageKey(`project-edits/${id}/${draft.id}/${change.path}`);
    const source = await openSnapshotFile(intake.path, id, file);
    try {
      await putVerifiedFile(managed.path, destination, source.createReadStream({ start: 0, autoClose: false }), file.size, file.hash);
    } finally { await source.close(); }
    const stats = await lstat(join(managed.path, destination));
    const extension = extname(change.path).toLowerCase();
    const mtime = Math.trunc(stats.mtimeMs);
    await client.query(`INSERT INTO assets (id,project_id,storage_kind,relative_path,project_relative_path,name,
      kind,extension,size_bytes,mtime_ms,inode,device,content_hash)
      VALUES ($1,$2,'managed',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [file.assetId, id, destination, change.path, basename(change.path), classifyLibraryExtension(extension),
      extension, file.size, mtime, stats.ino, stats.dev, file.hash]);
    await client.query('INSERT INTO asset_versions (id,asset_id,content_hash,size_bytes,mtime_ms) VALUES ($1,$2,$3,$4,$5)',
      [file.versionId, file.assetId, file.hash, file.size, mtime]);
    await client.query('UPDATE assets SET current_version_id=$2 WHERE id=$1', [file.assetId, file.versionId]);
  }
  await editStorage(options, path, draft.storage);
  await client.query('UPDATE project_snapshots SET published_at=now(),decided_by=$2 WHERE id=$1', [draft.id, actor]);
  await client.query('UPDATE projects SET updated_at=now() WHERE id=$1', [id]);
}
