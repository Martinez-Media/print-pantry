import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, rename, rm, statfs, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { FastifyBaseLogger } from 'fastify';
import { validatedImageType } from './image-validation.js';
import type { Preview } from './preview-cache.js';

const maxPoster = 8 * 1024 * 1024;
const digestBytes = 32;
const renderer = 'poster-v4';

// Single-writer cache on the private intake volume. No paths or identifiers
// from an upload are used as filenames. Only complete, verified images persist.
export function createPosterStore(intake: string, log: Pick<FastifyBaseLogger, 'warn'>,
  maxBytes = 512 * 1024 * 1024, maxEntries = 10_000) {
  const root = resolve(intake, '.preview-cache');
  const entries = new Map<string, number>();
  let bytes = 0;
  let writes = Promise.resolve();
  let initialized: Promise<void> | undefined;
  let saturated = false;
  let rootIdentity: string | undefined;
  const filename = (key: string) => createHash('sha256').update(`${renderer}:${key}`).digest('hex') + '.poster';
  const digest = (name: string, data: Buffer) => createHash('sha256').update(name).update(data).digest();

  async function checkRoot() {
    const stats = await lstat(root);
    if (!stats.isDirectory() || await realpath(root) !== root || (stats.mode & 0o077) ||
        (process.getuid && stats.uid !== process.getuid())) {
      throw new Error('Preview cache must be a private directory without symlinks');
    }
    const id = `${stats.dev}:${stats.ino}`;
    if (rootIdentity && id !== rootIdentity) throw new Error('Preview cache directory changed; restart to reindex');
    rootIdentity = id;
  }

  async function trim(extra: number, count: number) {
    while (bytes + extra > maxBytes || entries.size + count > maxEntries) {
      const oldest = entries.keys().next().value!;
      try { await unlink(join(root, oldest)); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      bytes -= entries.get(oldest)!;
      entries.delete(oldest);
    }
  }

  async function initialize() {
    // Do not recreate a missing intake mount or follow a replacement symlink.
    if (await realpath(intake) !== resolve(intake)) throw new Error('Invalid preview cache parent');
    try { await mkdir(root, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    await checkRoot();
    const files = [];
    for (const item of await readdir(root, { withFileTypes: true })) {
      if (!item.isFile()) continue;
      if (/^[0-9a-f-]{36}\.partial$/.test(item.name)) {
        await unlink(join(root, item.name));
      } else if (/^[0-9a-f]{64}\.poster$/.test(item.name)) {
        const stats = await lstat(join(root, item.name));
        files.push({ name: item.name, size: stats.size, time: stats.mtimeMs });
      }
    }
    entries.clear();
    bytes = 0;
    for (const file of files.sort((a, b) => a.time - b.time)) {
      entries.set(file.name, file.size);
      bytes += file.size;
    }
    await trim(0, 0);
  }

  async function ready() {
    initialized ??= initialize().catch(error => { initialized = undefined; throw error; });
    await initialized;
    await checkRoot();
  }

  async function read(key: string): Promise<Preview | undefined> {
    const name = filename(key);
    try {
      await ready();
      const length = entries.get(name);
      if (length === undefined) return;
      const handle = await open(join(root, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stats = await handle.stat();
        if (!stats.isFile() || stats.size !== length || length <= digestBytes || length > maxPoster + digestBytes) {
          throw new Error('Invalid cached poster size');
        }
        const data = Buffer.alloc(length);
        if ((await handle.read(data, 0, length, 0)).bytesRead !== length) throw new Error('Incomplete cached poster');
        const image = data.subarray(digestBytes);
        const mimeType = validatedImageType(image);
        if (!mimeType || !digest(name, image).equals(data.subarray(0, digestBytes))) throw new Error('Invalid cached poster');
        if (entries.get(name) === length) {
          entries.delete(name);
          entries.set(name, length);
        }
        return { bytes: image, mimeType };
      } finally { await handle.close(); }
    } catch (err) {
      log.warn({ err }, 'Cannot read cached poster; regenerating from the managed file');
    }
  }

  function write(key: string, image: Preview, backfill: boolean) {
    const length = image.bytes.length + digestBytes;
    if (length > maxBytes || image.bytes.length > maxPoster) return;
    writes = writes.then(async () => {
      await ready();
      const name = filename(key);
      const previous = entries.get(name);
      // Startup must not evict a warm library to regenerate older covers.
      if (backfill && previous === undefined && (bytes + length > maxBytes || entries.size >= maxEntries)) {
        saturated = true;
        return;
      }
      const disk = await statfs(root);
      if (disk.bavail * disk.bsize < length + 256 * 1024 * 1024) throw new Error('Low disk space; skipped poster cache write');
      if (previous !== undefined) {
        // Replacing a corrupt entry should not evict another valid poster.
        await rm(join(root, name), { force: true });
        entries.delete(name);
        bytes -= previous;
      }
      await trim(length, 1);
      const temp = join(root, `${randomUUID()}.partial`);
      try {
        await writeFile(temp, Buffer.concat([digest(name, image.bytes), image.bytes]), { flag: 'wx', mode: 0o600 });
        await rename(temp, join(root, name));
        entries.set(name, length);
        bytes += length;
      } finally {
        await rm(temp, { force: true });
      }
    }).catch(err => {
      saturated = true;
      log.warn({ err }, 'Cannot persist poster; using memory cache only');
    });
    return writes;
  }

  return {
    read, write,
    async has(key: string) {
      try {
        await ready();
        return entries.has(filename(key));
      } catch (err) {
        saturated = true;
        throw err;
      }
    },
    full: () => saturated || entries.size >= maxEntries || bytes >= maxBytes,
  };
}
