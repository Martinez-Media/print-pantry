import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { createPreviewLimiter } from './preview-limit.js';

const genericFolders = new Set(['files', 'stl', '3mf', 'obj', 'models', 'docs', 'exports', 'images', 'source', 'sources']);

export function fileVariant(relativePath: string): string | null {
  return relativePath.split('/').slice(0, -1).filter(folder => !genericFolders.has(folder.toLowerCase())).join('/') || null;
}

export function validateRelativePath(relativePath: string): string[] {
  if (!relativePath || relativePath.includes('\0') || relativePath.includes('\\') || path.posix.isAbsolute(relativePath)) {
    throw new InvalidLibraryPathError();
  }
  const parts = relativePath.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..')) throw new InvalidLibraryPathError();
  return parts;
}

export class InvalidLibraryPathError extends Error {
  constructor() { super('Invalid or unsafe library path'); }
}

export class LibraryUnavailableError extends Error {
  constructor() { super('Library storage is unavailable'); }
}

export class ManagedFileChangedError extends Error {}

const verifyDownload = createPreviewLimiter();

export async function openManagedFile(root: string | undefined, asset: {
  relative_path: string; size_bytes: string | number; mtime_ms: string | number; content_hash: string | null;
}) {
  if (!root) throw new LibraryUnavailableError();
  const { handle, stats } = await openLibraryFile(root, asset.relative_path);
  try {
    if (stats.size !== Number(asset.size_bytes) || Math.abs(stats.mtimeMs - Number(asset.mtime_ms)) > 1) {
      throw new ManagedFileChangedError('Managed file changed; inspect storage before downloading');
    }
    await verifyDownload(async () => {
      const hash = createHash('sha256');
      for await (const chunk of handle.createReadStream({ start: 0, autoClose: false })) hash.update(chunk);
      const after = await handle.stat();
      if (hash.digest('hex') !== asset.content_hash || after.size !== stats.size ||
        Math.abs(after.mtimeMs - stats.mtimeMs) > 1) {
        throw new ManagedFileChangedError('Managed file content changed; inspect storage before downloading');
      }
    });
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

export function clientPath(prefix: string | undefined, relativePath: string): string | null {
  if (!prefix) return null;
  if (!path.posix.isAbsolute(prefix) || prefix.includes('\0') || prefix.includes('\\')) {
    throw new Error('Client mount prefix must be an absolute POSIX path');
  }
  const parts = validateRelativePath(relativePath);
  return path.posix.join(prefix, ...parts);
}

export async function openLibraryFile(root: string, relativePath: string) {
  const parts = validateRelativePath(relativePath);
  let canonicalRoot: string;
  try {
    canonicalRoot = await realpath(root);
  } catch (error) {
    if (error instanceof Error && 'code' in error &&
      (error.code === 'ENOENT' || error.code === 'ENOTDIR' || error.code === 'EIO')) {
      throw new LibraryUnavailableError();
    }
    throw error;
  }
  let cursor = canonicalRoot;
  const expected: Array<{ path: string; dev: number; ino: number }> = [];
  for (const part of parts) {
    cursor = path.join(cursor, part);
    const stats = await lstat(cursor);
    if (stats.isSymbolicLink()) throw new InvalidLibraryPathError();
    expected.push({ path: cursor, dev: stats.dev, ino: stats.ino });
  }
  const canonicalFile = await realpath(cursor);
  if (!canonicalFile.startsWith(canonicalRoot + path.sep)) throw new InvalidLibraryPathError();
  const handle = await open(canonicalFile, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) throw new InvalidLibraryPathError();
    const final = expected[expected.length - 1];
    if (final.dev !== stats.dev || final.ino !== stats.ino || await realpath(cursor) !== canonicalFile) {
      throw new InvalidLibraryPathError();
    }
    for (const entry of expected) {
      const current = await lstat(entry.path);
      if (current.isSymbolicLink() || current.dev !== entry.dev || current.ino !== entry.ino) {
        throw new InvalidLibraryPathError();
      }
    }
    return { handle, stats, canonicalFile };
  } catch (error) {
    await handle.close();
    throw error;
  }
}
