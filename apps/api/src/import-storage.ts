import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath, rm } from 'node:fs/promises';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { crc32 } from 'node:zlib';
import * as yauzl from 'yauzl';
import { isArchiveOrBackup, isOsMetadata, isReservedProjectPath, linkedLayout, managedManifestPath, type ImportPlanFile } from '@print-pantry/contracts';
import { classifyLibraryExtension } from '@print-pantry/indexer';
import { openLibraryFile, validateRelativePath } from './files.js';

export const importLimits = {
  uploadBytes: 256 * 1024 * 1024,
  expandedBytes: 512 * 1024 * 1024,
  totalBytes: 1024 * 1024 * 1024,
  planBytes: 8 * 1024 * 1024,
  files: 1000,
  uploads: 50,
};

export class IntakeError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

export type ImportStorage = { intakeRoot: string; managedRoot: string };
export type StoredFile = {
  id: string; originalPath: string; storedPath: string; hash: string; size: number;
};

function relativeParts(value: string): string[] {
  let parts: string[];
  try { parts = validateRelativePath(value); } catch { throw new IntakeError('File paths must be relative and cannot contain traversal or backslashes'); }
  if (/^[a-z]:\//i.test(value)) throw new IntakeError('File paths cannot be absolute Windows paths');
  if (parts.some((part) => Buffer.byteLength(part) > 200 || /\p{Cc}/u.test(part))) {
    throw new IntakeError('A source filename exceeds filename/depth limits or contains control characters');
  }
  return parts;
}

function sourcePath(value: string): string[] {
  const parts = relativeParts(value);
  if (value.length > 700 || parts.length > 12) throw new IntakeError('A source filename exceeds filename/depth limits or contains control characters');
  return parts;
}

function checkPortable(value: string, parts: string[]): string {
  if (parts.some((part) => /[<>:"|?*]/.test(part) ||
    /[. ]$/.test(part) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) {
    throw new IntakeError(`A file path contains nonportable characters: ${JSON.stringify(value)}`);
  }
  return value;
}

export function portablePath(value: string): string {
  return checkPortable(value, sourcePath(value));
}

// Internal keys include generated directories outside the reviewed path's length and depth budget.
export function storageKey(value: string): string {
  return checkPortable(value, relativeParts(value));
}

export function pathKey(value: string): string { return value.normalize('NFC').toLowerCase(); }

export function normalizeImportPath(value: string): string {
  return value.split('/').map((part) => {
    const normalized = part.replace(/[<>:"|?*]/g, '_').replace(/[. ]+$/, '_');
    return /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(normalized) ? `_${normalized}` : normalized;
  }).join('/');
}

export function projectDestinationKey(path: string) {
  portablePath(path);
  if (isReservedProjectPath(path)) {
    throw new IntakeError(`${managedManifestPath} is reserved for the generated recovery/catalog manifest`);
  }
  return pathKey(path);
}

export function validatePlanPaths(files: Pick<ImportPlanFile, 'path' | 'include'>[], directories: string[] = []) {
  const paths = new Set<string>();
  for (const file of files.filter((entry) => entry.include)) {
    const key = projectDestinationKey(file.path);
    if (paths.has(key)) throw new IntakeError(`Two selected files have the same destination: ${file.path}`);
    paths.add(key);
  }
  for (const value of paths) {
    const parts = value.split('/');
    for (let i = 1; i < parts.length; i++) {
      if (paths.has(parts.slice(0, i).join('/'))) throw new IntakeError('A destination file conflicts with a directory');
    }
  }
  const folders = new Set<string>();
  for (const directory of directories) {
    const key = projectDestinationKey(directory);
    if (folders.has(key)) throw new IntakeError('Two source directories have the same portable destination. Choose standardization or smaller project roots.');
    folders.add(key);
    const parts = key.split('/');
    if (parts.some((_, index) => paths.has(parts.slice(0, index + 1).join('/')))) {
      throw new IntakeError('A destination file conflicts with a preserved directory');
    }
  }
}

export function projectSlug(name: string) {
  return name.normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 90).replace(/_+$/g, '') || 'print';
}

export async function rootIdentity(root: string) {
  const path = resolve(root);
  const stats = await lstat(path, { bigint: true });
  if (!stats.isDirectory() || await realpath(path) !== path) {
    throw new IntakeError('Import storage root must be a real directory without symlink components', 503);
  }
  return { path, dev: String(stats.dev), ino: String(stats.ino) };
}

export async function safeDirectory(root: string, path = '') {
  let current = (await rootIdentity(root)).path;
  if (path) for (const part of storageKey(path).split('/')) {
    current = join(current, part);
    await mkdir(current, { mode: 0o700 }).catch((error: unknown) => {
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
    });
    if (!(await lstat(current)).isDirectory()) throw new IntakeError('Symlinks and non-directory storage components are not allowed', 422);
  }
  return current;
}

function checkSeparation(storage: ImportStorage, legacyRoot?: string) {
  const roots = [storage.intakeRoot, storage.managedRoot, ...(legacyRoot ? [legacyRoot] : [])].map((root) => resolve(root));
  if (roots.some((root, index) => roots.slice(index + 1).some(other => overlappingPaths(root, other)))) {
    throw new IntakeError('Intake, managed, and legacy storage roots must be separate, non-nested directories', 503);
  }
}

export function overlappingPaths(a: string, b: string) {
  return [relative(a, b), relative(b, a)].some(path => path !== '..' && !path.startsWith(`..${sep}`));
}

async function checkLegacy(storage: ImportStorage, legacyRoot?: string) {
  checkSeparation(storage, legacyRoot);
  if (!legacyRoot) return;
  try {
    const canonical = await realpath(legacyRoot);
    checkSeparation(storage, canonical);
    return await rootIdentity(canonical);
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
  }
}

// Only explicit development/test setup may create the configured roots.
export async function provisionStorage(storage: ImportStorage, legacyRoot?: string) {
  await checkLegacy(storage, legacyRoot);
  for (const root of [storage.intakeRoot, storage.managedRoot]) {
    const missing: string[] = [];
    let parent = resolve(root);
    for (;;) {
      try { await rootIdentity(parent); break; }
      catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT') || dirname(parent) === parent) throw error;
        missing.push(parent);
        parent = dirname(parent);
      }
    }
    for (const path of missing.reverse()) await mkdir(path, { mode: 0o700 });
  }
  return validateStorage(storage, legacyRoot);
}

export type StorageIdentity = Awaited<ReturnType<typeof validateStorage>>;

export async function validateStorage(storage: ImportStorage, legacyRoot?: string) {
  const legacy = await checkLegacy(storage, legacyRoot);
  const [intake, managed] = await Promise.all([rootIdentity(storage.intakeRoot), rootIdentity(storage.managedRoot)]);
  if (intake.dev === managed.dev && intake.ino === managed.ino) {
    throw new IntakeError('Intake and managed roots must not be mounts of the same directory', 503);
  }
  if (legacy && [intake, managed].some((root) => root.dev === legacy.dev && root.ino === legacy.ino)) {
    throw new IntakeError('Writable storage must not be another mount of the legacy source directory', 503);
  }
  return { intake, managed };
}

export async function storeStream(
  stream: Readable, root: string, path: string, limit: number,
): Promise<{ hash: string; size: number; crc: number }> {
  storageKey(path);
  await safeDirectory(root, dirname(path) === '.' ? '' : dirname(path));
  const handle = await open(join(root, path), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  const hash = createHash('sha256');
  let size = 0;
  let crc = 0;
  try {
    await pipeline(stream, new Writable({
      write(chunk: Buffer, _encoding, callback) {
        size += chunk.length;
        if (size > limit) return callback(new IntakeError('Upload or expanded file exceeds the configured size limit', 413));
        hash.update(chunk);
        crc = crc32(chunk, crc);
        void handle.writeFile(chunk).then(() => callback(), callback);
      },
    }));
    await handle.sync();
    return { hash: hash.digest('hex'), size, crc };
  } finally {
    await handle.close();
  }
}

export async function storeJson(root: string, path: string, value: unknown) {
  const bytes = Buffer.from(JSON.stringify(value, null, 2) + '\n');
  await storeStream(Readable.from(bytes), root, path, bytes.length);
}

async function openZip(path: string): Promise<yauzl.ZipFile> {
  return new Promise((resolveZip, reject) => {
    yauzl.open(path, { lazyEntries: true, strictFileNames: true, validateEntrySizes: true, autoClose: false }, (error, zip) => {
      if (error || !zip) reject(new IntakeError('ZIP could not be read; upload a valid, unencrypted ZIP archive'));
      else resolveZip(zip);
    });
  });
}

export async function receiveUpload(
  stream: Readable, root: string, requestId: string, name: string,
  limits = importLimits,
): Promise<{ original: { path: string; hash: string; size: number }; files: StoredFile[] }> {
  sourcePath(name);
  const batch = `${requestId}/batches/${randomUUID()}`;
  const batchRoot = await safeDirectory(root, batch);
  const identity = await rootIdentity(batchRoot);
  try {
    await storeJson(batchRoot, 'receipt.json', {
      schemaVersion: 1, importId: requestId, originalName: name, receivedAt: new Date().toISOString(),
    });
    return await expandUpload(stream, batchRoot, name, batch, limits);
  } catch (error) {
    const current = await rootIdentity(batchRoot);
    if (current.dev === identity.dev && current.ino === identity.ino) await rm(batchRoot, { recursive: true, force: true });
    throw error;
  }
}

async function expandUpload(stream: Readable, batchRoot: string, name: string, batch: string, limits: typeof importLimits) {
  const originalPath = `${batch}/original`;
  const original = await storeStream(stream, batchRoot, 'original', limits.uploadBytes);
  const files: StoredFile[] = [];
  if (extname(name).toLowerCase() !== '.zip') {
    files.push({ id: randomUUID(), originalPath: name, storedPath: originalPath, hash: original.hash, size: original.size });
  } else {
    const zip = await openZip(join(batchRoot, 'original'));
    let count = 0;
    let expanded = 0;
    const paths = new Set<string>();
    try {
      await new Promise<void>((resolveZip, reject) => {
        zip.once('error', (error) => reject(new IntakeError(`ZIP validation failed: ${error.message}`)));
        zip.once('end', resolveZip);
        zip.on('entry', (entry: yauzl.Entry) => {
          void (async () => {
            count++;
            if (count > limits.files) throw new IntakeError('ZIP has too many entries', 413);
            const directory = entry.fileName.endsWith('/');
            const path = directory ? entry.fileName.slice(0, -1) : entry.fileName;
            sourcePath(path);
            const mode = (entry.externalFileAttributes >>> 16) & 0o170000;
            if ((mode && mode !== 0o100000 && mode !== 0o040000) || (entry.generalPurposeBitFlag & 1)) {
              throw new IntakeError('ZIP symlinks, special files, and encrypted entries are not allowed', 422);
            }
            if (paths.has(pathKey(path))) throw new IntakeError('ZIP has duplicate or case-colliding paths');
            paths.add(pathKey(path));
            if (!directory) {
              if (!Number.isSafeInteger(entry.uncompressedSize) || entry.uncompressedSize > limits.expandedBytes - expanded ||
                  (entry.compressedSize > 0 && entry.uncompressedSize / entry.compressedSize > 1000)) {
                throw new IntakeError('ZIP expansion exceeds size or compression-ratio limits', 413);
              }
              const input = await new Promise<Readable>((resolveStream, rejectStream) => {
                zip.openReadStream(entry, (error, file) => error || !file
                  ? rejectStream(new IntakeError('ZIP entry could not be read')) : resolveStream(file));
              });
              const key = `extracted/${randomUUID()}`;
              const stored = await storeStream(input, batchRoot, key, limits.expandedBytes - expanded);
              if (stored.crc !== entry.crc32) throw new IntakeError('ZIP entry checksum mismatch; obtain a fresh archive');
              expanded += stored.size;
              files.push({ id: randomUUID(), originalPath: path, storedPath: `${batch}/${key}`, hash: stored.hash, size: stored.size });
            }
            zip.readEntry();
          })().catch(reject);
        });
        zip.readEntry();
      });
    } finally {
      zip.close();
    }
    if (!files.length) throw new IntakeError('ZIP contains no files');
  }
  return { original: { path: originalPath, hash: original.hash, size: original.size }, files };
}

export const archiveBackupFolder = 'zip/backup';

export function standardFolder(originalPath: string, kind = classifyLibraryExtension(extname(originalPath))) {
  if (isArchiveOrBackup(originalPath)) return archiveBackupFolder;
  const name = originalPath.split('/').at(-1)!;
  if (/^(readme|licen[cs]e(?:[-_][^.]+)?|copying|authors|credits|attribution)(?:\.(txt|md|rst))?$/i.test(name) ||
      /^(source\.url|.+\.webloc)$/i.test(name)) return '';
  if (kind === 'mesh' || kind === 'source') return 'models';
  if (kind === 'print') return 'exports';
  if (kind === 'image') return 'images';
  return 'docs';
}

export function validateLinkedLayout(files: ImportPlanFile[]) {
  const { folder } = linkedLayout(files.map((file) => file.originalPath));
  if (folder && files.some((file) => !isOsMetadata(file.originalPath) &&
      (!file.include || file.path !== `${folder}/${file.originalPath}`))) {
    throw new IntakeError('Linked resources must stay included with their original relative paths. Correct the source and upload it again.');
  }
}

export function organizeFiles(files: StoredFile[]): { files: ImportPlanFile[]; warnings: string[] } {
  const included = files.filter((file) => !isOsMetadata(file.originalPath));
  const { folder: linkedFolder, model: linkedModels, html } = linkedLayout(files.map((file) => file.originalPath));
  const warnings = ['Original uploads are retained separately. Review file grouping, source attribution, and license before publishing.'];
  if (included.length !== files.length) warnings.push('Common operating-system metadata is excluded by default. It remains in the original uploads and can be included explicitly during review.');
  if (linkedModels) warnings.push('Linked model formats detected: supporting resources retain their original paths together under models/.');
  if (html) warnings.push('HTML documentation retains its resource paths and is download-only.');
  if (linkedModels && html) warnings.push('Mixed linked models and HTML detected: non-metadata files stay together under models/ to preserve shared resources.');
  let normalizedNames = false;
  const result = files.map((file): ImportPlanFile => {
    const include = !isOsMetadata(file.originalPath);
    const kind = classifyLibraryExtension(extname(file.originalPath));
    const folder = linkedFolder ?? standardFolder(file.originalPath, kind);
    const parts = file.originalPath.split('/');
    if (!linkedFolder) while (parts.length > 1 && (/^(files|models|stls?|steps?|images|docs|documentation|exports)$/i.test(parts[0]) ||
      folder === archiveBackupFolder && /^(misc|zip|back[-_ ]?ups?|archives?)$/i.test(parts[0]))) parts.shift();
    const proposedPath = folder ? `${folder}/${parts.join('/')}` : parts.at(-1)!;
    const path = linkedFolder ? proposedPath : normalizeImportPath(proposedPath);
    normalizedNames ||= include && path !== proposedPath;
    return {
      id: file.id, versionId: randomUUID(), originalPath: file.originalPath,
      path, size: file.size, hash: file.hash, kind, include,
    };
  });
  if (normalizedNames) warnings.push('Nonportable names were normalized in the proposed paths. Original names and bytes are retained. Review renamed paths before publishing.');
  return { files: result, warnings };
}

export async function hashStoredFile(root: string, path: string, options?: { sync: boolean }) {
  const { handle, stats } = await openLibraryFile(root, path);
  try {
    const hash = createHash('sha256');
    for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk);
    const after = await handle.stat();
    if (after.size !== stats.size || after.mtimeMs !== stats.mtimeMs) throw new IntakeError('A stored file changed while verifying it', 409);
    if (options?.sync) await handle.sync();
    return { hash: hash.digest('hex'), size: stats.size, stats };
  } finally { await handle.close(); }
}
