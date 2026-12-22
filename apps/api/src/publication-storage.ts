import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { storageKey } from './import-storage.js';

export async function syncDirectory(path: string) {
  const handle = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { await handle.sync(); } finally { await handle.close(); }
}

export async function syncDirectoryChain(root: string, directory: string) {
  if (directory !== '.') storageKey(directory);
  for (let path = directory; ; path = dirname(path)) {
    await syncDirectory(join(root, path));
    if (path === '.') break;
  }
}

export function storedDirectories(files: string[], preserved: string[] = []) {
  const folders = new Set(preserved.map(storageKey));
  for (const file of [...folders, ...files]) {
    for (let path = dirname(storageKey(file)); path !== '.'; path = dirname(path)) folders.add(path);
  }
  return folders;
}

// Flush shared parents once, after the files and all of their children.
export async function syncStoredTree(root: string, directory: string, folders: Set<string>) {
  storageKey(directory);
  for (const path of [...folders].sort((a, b) => b.length - a.length)) {
    await syncDirectory(join(root, directory, storageKey(path)));
  }
  await syncDirectoryChain(root, directory);
}
