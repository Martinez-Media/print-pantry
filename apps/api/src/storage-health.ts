import { randomUUID } from 'node:crypto';
import { lstat, open, opendir, realpath, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { ImportStorage } from './import-storage.js';

async function probeStorageRoot(root: string, writable: boolean): Promise<void> {
  const path = resolve(root);
  if (!(await lstat(path)).isDirectory() || await realpath(path) !== path) {
    throw new Error('Storage root is not a canonical directory');
  }
  const directory = await opendir(path);
  try {
    await directory.read();
  } finally {
    await directory.close();
  }
  if (!writable) return;
  const probe = join(path, `.pantry-health-${randomUUID()}`);
  const handle = await open(probe, 'wx', 0o600);
  try {
    try {
      await handle.writeFile('print-pantry storage probe\n');
    } finally {
      await handle.close();
    }
  } finally {
    await unlink(probe);
  }
}

export function createStorageHealth(storage: ImportStorage, legacyRoot?: string) {
  type Result = Awaited<ReturnType<typeof probe>>;
  let inFlight: Promise<Result> | undefined;

  async function probe() {
    async function check(root: string, writable: boolean) {
      try {
        await probeStorageRoot(root, writable);
        return { status: 'ready' } as const;
      } catch (error) {
        return { status: 'unavailable', error } as const;
      }
    }
    const [intake, managed, legacy] = await Promise.all([
      check(storage.intakeRoot, true),
      check(storage.managedRoot, true),
      legacyRoot ? check(legacyRoot, false) : { status: 'not-configured' } as const,
    ]);
    return { intake, managed, legacy };
  }

  return () => {
    inFlight ??= probe().finally(() => { inFlight = undefined; });
    return inFlight;
  };
}
