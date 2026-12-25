import { createHash, randomUUID } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import { link, lstat, mkdir, open, opendir, readFile, realpath, unlink, type FileHandle } from 'node:fs/promises';
import { extname, isAbsolute, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { isExplicitBackup, isOsMetadata } from '@print-pantry/contracts';
import { classifyLibraryExtension } from '@print-pantry/indexer';
import { importLimits, IntakeError, overlappingPaths, pathKey, portablePath, rootIdentity } from './import-storage.js';
import { editStorage, type EditOptions } from './project-edit-storage.js';

export type WorkspaceOptions = EditOptions & {
  workspaceRoot?: string;
  workspaceClientMountPrefix?: string;
  managedClientMountPrefix?: string;
};

// Bind mounts can hide a nested source behind unrelated container paths.
export function checkMounts(paths: string[], mountInfo: string) {
  const mounts = mountInfo.trim().split('\n').map(line => {
    const [, , device, source, target] = line.split(' ');
    const decode = (path: string) => path.replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8)));
    return { device, source: decode(source), target: decode(target) };
  }).sort((a, b) => b.target.length - a.target.length);
  const [workspace, ...others] = paths.map(path => {
    const mount = mounts.find(m => m.target === '/' || path === m.target || path.startsWith(`${m.target}/`))!;
    return { device: mount.device, path: join(mount.source, path.slice(mount.target.length)) };
  });
  for (const mount of mounts) {
    if (paths.slice(1).some(root => mount.target.startsWith(`${root}/`))) {
      others.push({ device: mount.device, path: mount.source });
    }
  }
  if (others.some(other => workspace.device === other.device && overlappingPaths(workspace.path, other.path)) ||
      mounts.some(m => m.target.startsWith(`${paths[0]}/`))) {
    throw new IntakeError('The working folder must use a separate, non-nested mount without submounts.', 503);
  }
}

export function workspacePrefix(options: WorkspaceOptions) {
  const prefix = options.workspaceClientMountPrefix;
  if (prefix && (!isAbsolute(prefix) || prefix.includes('\\') || resolve(prefix) === '/' || /\p{Cc}/u.test(prefix) ||
      prefix.split('/').includes('..') || (options.managedClientMountPrefix &&
      overlappingPaths(pathKey(prefix), pathKey(options.managedClientMountPrefix))))) {
    throw new IntakeError('Configure a separate Mac mount path for working folders.', 503);
  }
  return prefix;
}

async function workspaceRoot(options: WorkspaceOptions, projectPath: string) {
  const root = options.workspaceRoot;
  if (!root || !isAbsolute(root)) throw new IntakeError('Configure an absolute working folder root first.', 503);
  workspacePrefix(options);
  const edits = await editStorage(options, projectPath);
  const workspace = await rootIdentity(root);
  const protectedRoots = [edits.managed, edits.intake];
  if (options.root) protectedRoots.push(await rootIdentity(await realpath(options.root)));
  if (protectedRoots.some(other => overlappingPaths(workspace.path, other.path) ||
      (workspace.dev === other.dev && workspace.ino === other.ino))) {
    throw new IntakeError('Keep the working folder separate from managed files, originals and intake.', 503);
  }
  checkMounts([workspace.path, ...protectedRoots.map(other => other.path)], await readFile('/proc/self/mountinfo', 'utf8'));
  return { workspace, edits };
}

export const folderName = (projectId: string, id: string) => `project-${projectId}-${id}`;
export type FolderStorage = Awaited<ReturnType<typeof createFolder>> & { layout?: 'flat' | 'tree' };

export async function createFolder(options: WorkspaceOptions, projectPath: string, name: string) {
  const roots = await workspaceRoot(options, projectPath);
  const root = await openDirectory(roots.workspace);
  try {
    const path = join(roots.workspace.path, name);
    const anchored = join(descriptor(root), name);
    await mkdir(anchored, { mode: 0o700 });
    const created = await lstat(anchored, { bigint: true });
    await root.sync();
    const folder = await rootIdentity(path);
    if (folder.ino !== String(created.ino) || folder.dev !== String(created.dev)) {
      throw new IntakeError('The new working folder changed. Check the mount.', 409);
    }
    return { ...roots, folder };
  } finally { await root.close(); }
}

// Anchor operations to an open directory on the Linux server, not a replaceable share path.
const descriptor = (handle: FileHandle) => `/proc/self/fd/${handle.fd}`;
async function openDirectory(expected: Awaited<ReturnType<typeof rootIdentity>>) {
  const handle = await open(expected.path, constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_RDONLY);
  try {
    const stats = await handle.stat({ bigint: true });
    if (String(stats.ino) !== expected.ino || String(stats.dev) !== expected.dev || await realpath(descriptor(handle)) !== expected.path) {
      throw new IntakeError('Working folder changed. Check the mount before continuing.', 409);
    }
    return handle;
  } catch (error) { await handle.close(); throw error; }
}

export async function checkFolder(options: WorkspaceOptions, projectPath: string, name: string, storage: FolderStorage) {
  const roots = await workspaceRoot(options, projectPath);
  const folder = await rootIdentity(join(roots.workspace.path, name));
  const { layout, ...identity } = storage;
  if ((layout && layout !== 'flat' && layout !== 'tree') || !isDeepStrictEqual({ ...roots, folder }, identity)) {
    throw new IntakeError('Working folder or project storage changed. Restore the original mounts.', 409);
  }
}

export async function withFolder<T>(storage: FolderStorage, work: (path: string, handle: FileHandle) => Promise<T>) {
  const directory = await openDirectory(storage.folder);
  try { return await work(descriptor(directory), directory); }
  finally { await directory.close(); }
}

export function ignoredWorkspaceEntry(name: string) {
  return isOsMetadata(name) || isExplicitBackup(name) ||
    /^[.~$]|\.part\.|(?:^|[._ -])(?:tmp|temp|bak|partial|crdownload|autosave)(?:[._ -]|$)/i.test(name);
}

function candidate(name: string) {
  return ['mesh', 'source'].includes(classifyLibraryExtension(extname(name))) && !ignoredWorkspaceEntry(name);
}

export function checkName(name: string) {
  if (!candidate(name) || name.includes('/') || Buffer.byteLength(name) > 170 || name.includes('\uFFFD')) {
    throw new IntakeError('Use a final model or CAD filename of at most 170 bytes.', 422);
  }
  portablePath(name);
}

// Every component is opened relative to a pinned parent, never via a user-writable path string.
export async function withSubfolder<T>(storage: FolderStorage, parent: FileHandle, parts: string[], create: boolean,
  work: (directory: string, handle: FileHandle, verify: () => Promise<void>) => Promise<T>): Promise<T> {
  if (parts.length) {
    if (storage.layout !== 'tree' || parts.some(ignoredWorkspaceEntry)) {
      throw new IntakeError('Choose one folder for hidden or backup source directories.', 422);
    }
    portablePath(parts.join('/'));
  }
  let directory = parent;
  const handles: FileHandle[] = [];
  try {
    let expected = storage.folder.path;
    for (const part of parts) {
      const path = join(descriptor(directory), part);
      if (create) {
        try { await mkdir(path, { mode: 0o700 }); await directory.sync(); }
        catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error; }
      }
      directory = await open(path, constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_RDONLY);
      handles.push(directory);
      expected = join(expected, part);
      if (await realpath(descriptor(directory)) !== expected || String((await directory.stat({ bigint: true })).dev) !== storage.folder.dev) {
        throw new IntakeError('Workspace subfolder changed. Check the folder and retry.', 409);
      }
    }
    const verify = async () => {
      if (await realpath(descriptor(directory)) !== expected) throw new IntakeError('Workspace folder moved. Reload and retry.', 409);
    };
    await verify();
    return await work(descriptor(directory), directory, verify);
  } finally { await Promise.all(handles.map(handle => handle.close())); }
}

export async function entries(storage: FolderStorage, root: FileHandle) {
  const names = new Map<string, string>();
  const paths = new Map<string, string>();
  const folders = new Set<string>();
  async function visit(parts: string[]) {
    await withSubfolder(storage, root, parts, false, async (directory, _, verify) => {
      for await (const entry of await opendir(directory)) {
        const name = [...parts, entry.name].join('/');
        const key = pathKey(name);
        if (paths.has(key)) throw new IntakeError('Rename entries that differ only in case or Unicode spelling.', 409);
        paths.set(key, name);
        if (paths.size > 150) throw new IntakeError('Keep at most 150 entries in the working folder.', 413);
        if (entry.isSymbolicLink()) throw new IntakeError('Remove links from the working folder.', 422);
        if (isOsMetadata(entry.name)) continue;
        if (entry.isDirectory() && storage.layout === 'tree') {
          if (ignoredWorkspaceEntry(entry.name)) continue;
          portablePath(name);
          folders.add(key);
          await visit([...parts, entry.name]);
        } else if (!entry.isFile()) {
          throw new IntakeError('Remove special files or unsupported subfolders. Use the original folders layout for nested saves.', 422);
        } else if (candidate(entry.name)) {
          names.set(key, name);
          if (names.size > importLimits.uploads) throw new IntakeError('Keep at most 50 models in the working folder.', 413);
        }
      }
      await verify();
    });
  }
  await visit([]);
  return { names, paths, folders };
}

export function fingerprint(stats: BigIntStats) {
  if (!stats.isFile() || stats.nlink !== 1n) throw new IntakeError('Only regular, unlinked model files are supported.', 422);
  return [stats.dev, stats.ino, stats.size, stats.mtimeNs, stats.ctimeNs].join(':');
}

export async function readStableFile(path: string, expected: string, size: number,
  consume: (file: FileHandle, hash: string) => Promise<void>) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const unchanged = async () => {
      const current = await file.stat({ bigint: true });
      if (current.size !== BigInt(size) || fingerprint(current) !== expected ||
          fingerprint(await lstat(path, { bigint: true })) !== expected) {
        throw new IntakeError('Save in progress. Wait for the next check.', 409);
      }
    };
    await unchanged();
    const hash = await digest(file, size);
    await unchanged();
    await consume(file, hash);
  } finally { await file.close(); }
}

async function digest(file: FileHandle, size: number) {
  const hash = createHash('sha256');
  for await (const chunk of file.createReadStream({ start: 0, end: size - 1, autoClose: false })) hash.update(chunk);
  return hash.digest('hex');
}

export async function copyVerified(directory: string, handle: FileHandle, name: string, source: FileHandle,
  size: number, expectedHash: string, recheck: () => Promise<void>) {
  const temporary = join(directory, `.pantry-${randomUUID()}`);
  const destination = join(directory, name);
  const output = await open(temporary, 'wx+', 0o600);
  try {
    for await (const chunk of source.createReadStream({ start: 0, end: size - 1, autoClose: false })) {
      await output.writeFile(chunk);
    }
    await output.sync();
    const written = await output.stat({ bigint: true });
    const hash = await digest(output, size);
    await recheck();
    if (Number(written.size) !== size || hash !== expectedHash ||
        fingerprint(written) !== fingerprint(await lstat(temporary, { bigint: true }))) {
      throw new IntakeError('File changed during copy. Check storage and retry.', 409);
    }
    await link(temporary, destination);
  } finally {
    try {
      const current = await lstat(temporary, { bigint: true });
      const owned = await output.stat({ bigint: true });
      if (current.ino === owned.ino && current.dev === owned.dev) await unlink(temporary);
    } finally { await output.close(); }
  }
  await handle.sync();
  const stamp = fingerprint(await lstat(destination, { bigint: true }));
  await readStableFile(destination, stamp, size, async (_, actual) => {
    if (actual !== expectedHash) throw new IntakeError('Working file changed. Check the folder before retrying.', 409);
  });
  return stamp;
}
