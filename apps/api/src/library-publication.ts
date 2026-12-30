import { createHash, randomUUID } from 'node:crypto';
import type { Stats } from 'node:fs';
import { link, lstat, mkdir, opendir, realpath, rm } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import { Readable } from 'node:stream';
import { isDeepStrictEqual } from 'node:util';
import type { PoolClient } from 'pg';
import { classifyLibraryExtension } from '@print-pantry/indexer';
import { managedManifestPath, type LegacyImportProject, type LegacyPublicationReport } from '@print-pantry/contracts';
import { openLibraryFile, openManagedFile } from './files.js';
import { hashStoredFile, IntakeError, pathKey, portablePath, projectSlug, safeDirectory, storageKey, storeStream } from './import-storage.js';
import { storedDirectories, syncDirectory, syncDirectoryChain, syncStoredTree } from './publication-storage.js';
import { assertRestorable, checkEditDirectory, publishedPath } from './project-edit-storage.js';
import type { SnapshotChange } from './project-snapshots.js';
export { syncDirectoryChain } from './publication-storage.js';

type Connection = Pick<PoolClient, 'query'>;
type CatalogProject = {
  id: string; relative_path: string; storage_kind: 'legacy' | 'managed'; name: string;
  english_title: string | null;
  category_id: string | null; designer: string | null; source_url: string | null; missing_at: Date | null;
};
type CatalogAsset = {
  retired_at: Date | null;
  id: string; relative_path: string; project_relative_path: string; name: string; current_version_id: string;
  content_hash: string; size_bytes: string; mtime_ms: string; storage_kind: string; missing_at: Date | null;
  version_hash: string; version_asset_id: string; version_size: string; version_missing_at: Date | null;
};
type RegisteredFile = { id: string; versionId: string; originalPath: string; path: string; originalName: string; size: number; hash: string; existing: boolean };
export type PublicationItem = {
  projectId: string;
  managedPath: string;
  before: (Pick<CatalogProject, 'name' | 'category_id' | 'designer' | 'source_url'> & { english_title?: string | null }) | null;
  files: RegisteredFile[];
  publishedMetadata?: PublicationItem['before'];
  status: 'pending' | 'published' | 'restored';
};
type Roots = { sourceRoot: string; intakeRoot: string; managedRoot: string };
const absent = (error: unknown) => error instanceof Error && 'code' in error && error.code === 'ENOENT';
const at = (root: string, path: string) => root ? `${root}/${path}` : path;

async function catalogFiles(client: Connection, id: string, lock = false) {
  const { rows } = await client.query<CatalogAsset>(`SELECT a.*,v.asset_id AS version_asset_id,v.content_hash AS version_hash,
    v.size_bytes AS version_size,v.missing_at AS version_missing_at FROM assets a
    LEFT JOIN asset_versions v ON v.id=a.current_version_id WHERE a.project_id=$1 ORDER BY a.id${lock ? ' FOR UPDATE OF a' : ''}`, [id]);
  return rows;
}

function healthy(row: CatalogAsset, file: { hash: string; size: number }) {
  return row.missing_at === null && row.content_hash === file.hash && row.size_bytes === String(file.size) &&
    row.version_asset_id === row.id && row.version_missing_at === null && row.version_hash === file.hash && row.version_size === row.size_bytes;
}

export async function checkRetainedSource(client: Connection, roots: Roots, sessionId: string, sourcePath: string) {
  const retained = await client.query(`SELECT 1 FROM legacy_import_sessions s
    CROSS JOIN LATERAL jsonb_array_elements(s.snapshot->'session'->'publication'->'projects') p
    WHERE s.id<>$1 AND s.snapshot->>'sourceRoot'=$2 AND p->>'status'='published'
      AND (p->>'sourcePath'=$3 OR starts_with(p->>'sourcePath',$3||'/') OR starts_with($3,(p->>'sourcePath')||'/'))
    UNION ALL SELECT 1 FROM library_migration_projects
      WHERE legacy_root=$2 AND status='activated'
      AND (legacy_path=$3 OR starts_with(legacy_path,$3||'/') OR starts_with($3,legacy_path||'/'))
    LIMIT 1`, [sessionId, roots.sourceRoot, sourcePath]);
  if (retained.rowCount) throw new IntakeError(`Source already overlaps a published project: ${sourcePath}`, 409);
}

export async function reservation(client: Connection, roots: Roots, sessionId: string, project: LegacyImportProject): Promise<PublicationItem> {
  if (!project.sourcePath) throw new IntakeError('Select individual project folders before publishing the library root.', 409);
  await checkRetainedSource(client, roots, sessionId, project.sourcePath);
  const { rows } = await client.query<CatalogProject>(`SELECT * FROM projects WHERE storage_kind='legacy' AND
    (relative_path=$1 OR starts_with(relative_path,$1||'/') OR starts_with($1,relative_path||'/'))`, [project.sourcePath]);
  if (rows.length > 1 || rows.some((row) => row.relative_path !== project.sourcePath || row.missing_at !== null)) {
    throw new IntakeError(`Catalog boundaries overlap ${project.sourcePath}. Select the exact indexed project or resolve its boundaries first.`, 409);
  }

  const current = rows[0];
  const assets = current ? await catalogFiles(client, current.id) : [];
  const byPath = new Map(assets.map((row) => [row.relative_path, row]));
  const files: RegisteredFile[] = project.files.map((file) => {
    if (!file.hash) throw new IntakeError('Prepare and verify all files before publishing', 409);
    const existing = byPath.get(at(project.sourcePath, file.originalPath));
    if (existing && (existing.storage_kind !== 'legacy' || !healthy(existing, { hash: file.hash, size: file.size }))) {
      throw new IntakeError(`Indexed bytes changed for ${file.originalPath}. Rescan and review the source.`, 409);
    }
    if (existing) byPath.delete(existing.relative_path);
    return { id: existing?.id ?? file.id, versionId: existing?.current_version_id ?? randomUUID(),
      originalPath: file.originalPath, originalName: existing?.name ?? basename(file.originalPath),
      path: file.path, size: file.size, hash: file.hash, existing: Boolean(existing) };
  });
  if (byPath.size) throw new IntakeError(`Indexed files are missing from the plan for ${project.sourcePath}. Rescan and review the source.`, 409);
  const id = current?.id ?? (await client.query<{ id: string }>("SELECT nextval('project_id_seq')::text AS id")).rows[0].id;
  const base = `projects/${id}-${projectSlug(project.name)}`;
  const { rows: retained } = await client.query<{ path: string }>(`SELECT p->>'managedPath' AS path FROM legacy_import_sessions s
    CROSS JOIN LATERAL jsonb_array_elements(s.snapshot #> '{session,publication,projects}') p
    WHERE s.snapshot->>'managedRoot'=$1 AND p->>'projectId'=$2 AND p->>'status'='restored'
    UNION SELECT mp.managed_path AS path FROM library_migration_projects mp JOIN library_migrations m ON m.id=mp.migration_id
      WHERE m.managed_root=$1 AND mp.project_id=$2::bigint AND mp.status='restored'`,
  [roots.managedRoot, id]);
  const retainedPaths = new Set(retained.map((row) => row.path));
  let managedPath = base;
  for (let index = 2; retainedPaths.has(managedPath); index++) managedPath = `${base}-${index}`;
  return { projectId: id, managedPath,
    before: current ? metadata(current) : null, files, status: 'pending' };
}

export async function refreshReservation(client: Connection, roots: Roots, sessionId: string, project: LegacyImportProject, item: PublicationItem) {
  if (item.before) return item;
  const indexed = await client.query('SELECT 1 FROM projects WHERE storage_kind=$1 AND relative_path=$2', ['legacy', project.sourcePath]);
  if (!indexed.rowCount) return item;
  try { await lstat(join(roots.managedRoot, storageKey(item.managedPath))); }
  catch (error) {
    if (absent(error)) return reservation(client, roots, sessionId, project);
    throw error;
  }
  throw new IntakeError('The source was indexed after managed copying started. Review this project and start a new import; existing copies are retained.', 409);
}

function metadata(project: CatalogProject): NonNullable<PublicationItem['before']> {
  return { name: project.name, english_title: project.english_title, category_id: project.category_id, designer: project.designer, source_url: project.source_url };
}

async function assertCatalog(client: Connection, project: LegacyImportProject, item: PublicationItem, managed: boolean, lock = false, verifyRoot?: string) {
  const root = managed ? item.managedPath : project.sourcePath;
  const { rows } = await client.query<CatalogProject>(`SELECT * FROM projects WHERE id=$1 OR (storage_kind=$2 AND
    (relative_path=$3 OR starts_with(relative_path,$3||'/') OR starts_with($3,relative_path||'/')))${lock ? ' FOR UPDATE' : ''}`,
    [item.projectId, managed ? 'managed' : 'legacy', root]);
  const current = rows[0];
  if (!managed && !item.before && item.status === 'pending' && !rows.length) return;
  const expected = managed ? item.publishedMetadata : item.before ?? item.publishedMetadata;
  if (rows.length !== 1 || current.id !== item.projectId || current.relative_path !== root || current.missing_at !== null ||
    current.storage_kind !== (managed ? 'managed' : 'legacy') ||
    !expected || !isDeepStrictEqual(metadata(current), { english_title: null, ...expected })) {
    throw new IntakeError(`Catalog location or metadata changed for ${project.name}; review before continuing.`, 409);
  }

  const assets = await catalogFiles(client, current.id, lock);
  if (managed && lock) await assertRestorable(client, [current.id]);
  if (managed && verifyRoot) {
    const generated = await client.query<{ asset_id: string; version_id: string; content_hash: string; size_bytes: string; preview: string }>(
      `SELECT DISTINCT f.asset_id,f.version_id,f.content_hash,f.size_bytes,r.confirmation->>'previewId' AS preview
       FROM print_requests r JOIN print_request_files f ON f.request_id=r.id
       WHERE r.project_id=$1 AND r.customization IS NOT NULL`, [current.id]);
    for (const file of generated.rows) {
      const index = assets.findIndex(asset => asset.id === file.asset_id);
      const asset = assets[index];
      if (!asset?.retired_at || asset.current_version_id !== file.version_id || asset.storage_kind !== 'managed' ||
          asset.relative_path !== `generated/${current.id}/${file.preview}/custom.stl` ||
          !healthy(asset, { size: Number(file.size_bytes), hash: file.content_hash })) {
        throw new IntakeError(`Generated request identity changed for ${project.name}.`, 409);
      }
      const handle = await openManagedFile(verifyRoot, asset);
      await handle.close();
      assets.splice(index, 1);
    }
    const snapshots = await client.query<{ id: string; changes: SnapshotChange[] }>(
      'SELECT id,changes FROM project_snapshots WHERE project_id=$1 AND published_at IS NOT NULL', [current.id]);
    for (const snapshot of snapshots.rows) {
      for (const { path, file } of snapshot.changes) {
        if (!file) continue;
        const index = assets.findIndex(asset => asset.id === file.assetId);
        const asset = assets[index];
        if (!asset || asset.current_version_id !== file.versionId || asset.storage_kind !== 'managed' ||
            asset.name !== basename(path) || asset.project_relative_path !== path ||
            asset.relative_path !== `project-edits/${current.id}/${snapshot.id}/${path}` || !healthy(asset, file)) {
          throw new IntakeError(`Published snapshot identity changed for ${project.name}.`, 409);
        }
        const handle = await openManagedFile(verifyRoot, asset);
        await handle.close();
        assets.splice(index, 1);
      }
    }
    const edits = await client.query<{ id: string; asset_id: string; version_id: string; published_name: string; size_bytes: string; content_hash: string }>(
      `SELECT id,asset_id,version_id,published_name,size_bytes,content_hash FROM project_edits
       WHERE project_id=$1 AND published_at IS NOT NULL`, [current.id]);
    for (const edit of edits.rows) {
      const path = publishedPath(current.id, edit.id, edit.published_name);
      const file = { size: Number(edit.size_bytes), hash: edit.content_hash };
      const index = assets.findIndex(asset => asset.id === edit.asset_id);
      const asset = assets[index];
      if (!asset || asset.current_version_id !== edit.version_id || asset.storage_kind !== 'managed' ||
          asset.name !== edit.published_name || asset.project_relative_path !== edit.published_name ||
          asset.relative_path !== path || !healthy(asset, file)) {
        throw new IntakeError(`Published edit identity changed for ${project.name}.`, 409);
      }
      await checkEditDirectory(verifyRoot, path);
      const handle = await openManagedFile(verifyRoot, asset);
      await handle.close();
      assets.splice(index, 1);
    }
  }
  const files = new Map(item.files.filter((file) => managed || item.status === 'restored' || file.existing).map((file) => [file.id, file]));
  if (assets.length !== files.size || assets.some((row) => {
    const file = files.get(row.id);
    return !file || row.storage_kind !== current.storage_kind || row.current_version_id !== file.versionId ||
      row.relative_path !== at(root, managed ? file.path : file.originalPath) ||
      row.project_relative_path !== (managed ? file.path : file.originalPath) ||
      row.name !== (managed ? basename(file.path) : file.originalName) || !healthy(row, file);
  })) throw new IntakeError(`Catalog file identities changed for ${project.name}; review before continuing.`, 409);
}

export async function verifyPublicationTarget(client: Connection, project: LegacyImportProject, item: PublicationItem) {
  await assertCatalog(client, project, item, false);
  const conflict = await client.query(`SELECT 1 FROM projects WHERE storage_kind='managed' AND
    (lower(relative_path)=lower($1) OR starts_with(lower(relative_path),lower($1)||'/') OR starts_with(lower($1),lower(relative_path)||'/')) LIMIT 1`,
  [item.managedPath]);
  if (conflict.rowCount) throw new IntakeError('Managed destination overlaps another catalog project.', 409);
}

function manifest(sessionId: string, project: LegacyImportProject, item: PublicationItem) {
  const { files, ...details } = project;
  return Buffer.from(JSON.stringify({ schemaVersion: 1, kind: 'legacy_import', sessionId, projectId: item.projectId,
    managedPath: item.managedPath, ...details, files: files.map((file, index) => ({
      originalPath: file.originalPath, path: file.path, size: file.size, hash: file.hash,
      assetId: item.files[index].id, versionId: item.files[index].versionId,
    })) }, null, 2) + '\n');
}

async function verifyFile(root: string, path: string, file: { size: number; hash: string }) {
  const actual = await hashStoredFile(root, path);
  if (actual.hash !== file.hash || actual.size !== file.size) throw new IntakeError(`Verification failed: ${path}`, 409);
  return actual.stats;
}

function directories(project: LegacyImportProject, filePaths: string[], preserve: boolean) {
  return storedDirectories(filePaths.map(portablePath), preserve ? project.directories.map(portablePath) : []);
}

async function verifyManaged(roots: Roots, sessionId: string, project: LegacyImportProject, item: PublicationItem, preserve: boolean) {
  const expected = manifest(sessionId, project, item);
  const root = join(roots.managedRoot, storageKey(item.managedPath));
  const remaining = new Set([managedManifestPath, ...item.files.map((file) => file.path)]);
  const folders = directories(project, [...remaining], preserve);
  async function walk(path: string) {
    const absolute = join(root, path);
    const before = await lstat(absolute);
    if (!before.isDirectory() || await realpath(absolute) !== absolute) throw new IntakeError('Managed directory is not safe to verify.', 409);
    for await (const entry of await opendir(absolute)) {
      const current = at(path, entry.name);
      if (entry.isDirectory() && folders.delete(current)) await walk(current);
      else if (!entry.isFile() || !remaining.delete(current)) throw new IntakeError(`Unexpected managed entry: ${current}`, 409);
    }
    const after = await lstat(absolute);
    if (after.dev !== before.dev || after.ino !== before.ino || after.mtimeMs !== before.mtimeMs) throw new IntakeError('Managed directory changed during verification.', 409);
  }
  await walk('');
  if (remaining.size || folders.size) throw new IntakeError('Managed copy is incomplete.', 409);
  await verifyFile(roots.managedRoot, at(item.managedPath, managedManifestPath), { size: expected.length, hash: digest(expected) });
  const stats: Stats[] = [];
  for (const file of item.files) stats.push(await verifyFile(roots.managedRoot, at(item.managedPath, file.path), file));
  return stats;
}

const digest = (buffer: Buffer) => createHash('sha256').update(buffer).digest('hex');

// Link a synced temporary file into place without ever replacing an existing destination.
export async function putVerifiedFile(root: string, destination: string, stream: Readable, size: number,
  expectedHash?: string | null, onCreated?: (identity: Stats) => void) {
  storageKey(destination);
  const temporary = `.pantry-temporary/${randomUUID()}`;
  try {
    const stored = await storeStream(stream, root, temporary, size);
    if (stored.size !== size || (expectedHash && stored.hash !== expectedHash)) throw new IntakeError('File contents changed. Nothing will be overwritten.', 409);
    const directory = dirname(destination);
    await safeDirectory(root, directory === '.' ? '' : directory);
    const identity = onCreated && await lstat(join(root, temporary));
    try {
      await link(join(root, temporary), join(root, destination));
      if (identity) onCreated(identity);
    }
    catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error; }
    await verifyFile(root, destination, stored);
    // The link and every newly created parent must survive before the worker records progress.
    await syncDirectoryChain(root, directory);
    return stored.hash;
  } finally { await rm(join(root, temporary), { force: true }); }
}

export async function prepareManaged(roots: Roots, sessionId: string, project: LegacyImportProject, item: PublicationItem, preserve: boolean) {
  const parent = await safeDirectory(roots.managedRoot, 'projects');
  const destination = join(roots.managedRoot, storageKey(item.managedPath));
  const folders = directories(project, item.files.map((file) => file.path), preserve);
  for await (const entry of await opendir(parent)) {
    if (pathKey(entry.name) === pathKey(basename(destination)) && entry.name !== basename(destination)) {
      throw new IntakeError('A case-equivalent managed destination exists.', 409);
    }
  }
  const bytes = manifest(sessionId, project, item);
  try { await mkdir(destination, { mode: 0o700 }); }
  catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error; }
  const manifestPath = at(item.managedPath, managedManifestPath);
  try { await verifyFile(roots.managedRoot, manifestPath, { size: bytes.length, hash: digest(bytes) }); }
  catch (error) {
    if (!absent(error)) throw error;
    if (!(await lstat(destination)).isDirectory() || await realpath(destination) !== destination) {
      throw new IntakeError('Managed destination is not a real directory.', 409);
    }
    const directory = await opendir(destination);
    try {
      if (await directory.read()) throw new IntakeError(`Managed destination exists without this import's manifest: ${item.managedPath}`, 409);
    } finally { await directory.close(); }
    await putVerifiedFile(roots.managedRoot, manifestPath, Readable.from(bytes), bytes.length, digest(bytes));
  }
  await syncDirectory(parent);
  for (const folder of folders) {
    await safeDirectory(roots.managedRoot, at(item.managedPath, folder));
  }
  for (const file of item.files) {
    const path = at(item.managedPath, file.path);
    try { await verifyFile(roots.managedRoot, path, file); continue; }
    catch (error) { if (!absent(error)) throw error; }
    const staged = await openLibraryFile(roots.intakeRoot, `legacy-imports/${sessionId}/organized/${project.key}/${file.path}`);
    try { await putVerifiedFile(roots.managedRoot, path, staged.handle.createReadStream({ autoClose: false }), file.size, file.hash); }
    finally { await staged.handle.close(); }
  }
  await syncStoredTree(roots.managedRoot, item.managedPath, folders);
  return verifyManaged(roots, sessionId, project, item, preserve);
}

export async function verifyOriginals(roots: Roots, project: LegacyImportProject, item: PublicationItem) {
  const stats: Stats[] = [];
  for (const file of item.files) stats.push(await verifyFile(roots.sourceRoot, at(project.sourcePath, file.originalPath), file));
  return stats;
}

export async function verifyRollback(roots: Roots, sessionId: string, project: LegacyImportProject, item: PublicationItem, preserve: boolean) {
  await verifyManaged(roots, sessionId, project, item, preserve);
  return verifyOriginals(roots, project, item);
}

export async function categoryId(client: Connection, category: string | null) {
  const parts = category?.split('/') ?? [];
  let parentId: string | null = null;
  for (const [index, name] of parts.entries()) {
    const result: { rows: Array<{ id: string }> } = await client.query(`INSERT INTO categories (name,relative_path,parent_id)
      VALUES ($1,$2,$3) ON CONFLICT (relative_path) DO UPDATE SET relative_path=EXCLUDED.relative_path RETURNING id`,
    [name, parts.slice(0, index + 1).join('/'), parentId]);
    parentId = result.rows[0].id;
  }
  return parentId;
}

export async function switchCatalog(client: PoolClient, project: LegacyImportProject, item: PublicationItem, publish: boolean, stats: Stats[]) {
  await assertCatalog(client, project, item, !publish, true);
  if (!publish) {
    const overlap = await client.query(`SELECT 1 FROM projects WHERE storage_kind='legacy' AND
      (relative_path=$1 OR starts_with(relative_path,$1||'/') OR starts_with($1,relative_path||'/')) LIMIT 1`, [project.sourcePath]);
    if (overlap.rowCount) throw new IntakeError('The original location now overlaps another catalog project.', 409);
  }
  const root = publish ? item.managedPath : project.sourcePath;
  const kind = publish ? 'managed' : 'legacy';
  const uniqueSource = [...new Set(project.evidence?.source.map((entry) => entry.canonicalUrl ?? entry.url))];
  const uniqueAuthor = [...new Set(project.evidence?.author.map((entry) => entry.name))];
  const details = publish ? {
    name: project.name, category_id: await categoryId(client, project.category),
    english_title: project.englishTitle === undefined ? item.before?.english_title ?? null : project.englishTitle,
    designer: item.before?.designer ?? (uniqueAuthor.length === 1 ? uniqueAuthor[0] : null),
    source_url: item.before?.source_url ?? (uniqueSource.length === 1 ? uniqueSource[0] : null),
  } : item.before ?? item.publishedMetadata!;
  if (publish && !item.before) {
    await client.query(`INSERT INTO projects (id,storage_kind,relative_path,name,category_id,designer,source_url,english_title) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [item.projectId, kind, root, details.name, details.category_id, details.designer, details.source_url, details.english_title ?? null]);
  } else {
    await client.query(`UPDATE projects SET storage_kind=$2,relative_path=$3,name=$4,category_id=$5,designer=$6,source_url=$7,english_title=$8,updated_at=now() WHERE id=$1`,
      [item.projectId, kind, root, details.name, details.category_id, details.designer, details.source_url, details.english_title ?? null]);
  }
  for (const [index, file] of item.files.entries()) {
    const stat = stats[index];
    const relative = publish ? file.path : file.originalPath;
    const name = publish ? basename(relative) : file.originalName;
    const location = [file.id, kind, at(root, relative), relative, name, Math.trunc(stat.mtimeMs), stat.ino, stat.dev];
    if (!publish || file.existing) {
      await client.query(`UPDATE assets SET storage_kind=$2,relative_path=$3,project_relative_path=$4,name=$5,mtime_ms=$6,inode=$7,device=$8,
        updated_at=now() WHERE id=$1`, location);
    } else {
      const extension = extname(relative).toLowerCase();
      await client.query(`INSERT INTO assets (id,storage_kind,relative_path,project_relative_path,name,mtime_ms,inode,device,project_id,sort_order,kind,extension,size_bytes,content_hash)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
      [...location, item.projectId, index, classifyLibraryExtension(extension), extension, file.size, file.hash]);
      await client.query('INSERT INTO asset_versions (id,asset_id,content_hash,size_bytes,mtime_ms) VALUES ($1,$2,$3,$4,$5)',
        [file.versionId, file.id, file.hash, file.size, Math.trunc(stat.mtimeMs)]);
      await client.query('UPDATE assets SET current_version_id=$2 WHERE id=$1', [file.id, file.versionId]);
    }
  }
  if (publish) item.publishedMetadata = details;
  item.status = publish ? 'published' : 'restored';
}

export async function reconcilePublication(client: Connection, roots: Roots, sessionId: string, project: LegacyImportProject,
  item: PublicationItem, preserve: boolean): Promise<LegacyPublicationReport['projects'][number]> {
  const status = item.status === 'restored' ? 'restored' : 'published';
  let issue: string | null = null;
  try {
    await verifyManaged(roots, sessionId, project, item, preserve);
    if (status === 'restored') await verifyOriginals(roots, project, item);
    await assertCatalog(client, project, item, status === 'published', false, roots.managedRoot);
  } catch (error) {
    issue = error instanceof IntakeError ? error.message : 'A required catalog or storage entry could not be read.';
  }
  return { key: project.key, projectId: item.projectId, managedPath: item.managedPath, sourcePath: project.sourcePath,
    fileCount: item.files.length, status, verified: issue === null, issue };
}
