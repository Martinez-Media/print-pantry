import { mkdtemp, open, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { expect, it, vi } from 'vitest';
import { createPreviewCache } from './preview-cache.js';
import { createPosterStore } from './poster-store.js';
import { previewQueue } from './preview-worker.js';
import { PreviewBusyError } from './preview-limit.js';

it('evicts by bytes and recency, isolates variants and retries failed work', async () => {
  const handle = await open(new URL(import.meta.url), 'r');
  try {
    const stats = await handle.stat();
    const cache = createPreviewCache(8);
    const render = vi.fn(async () => ({ bytes: Buffer.alloc(4), mimeType: 'image/webp' }));
    const get = (key: string) => cache(key, handle, stats, render);
    const [first, second] = await Promise.all([get('a'), get('a')]);
    expect(first).toBe(second);
    const evicted = await get('b');
    expect(await get('a')).toBe(first);
    await get('c');
    expect(await get('b')).not.toBe(evicted);
    expect(render).toHaveBeenCalledTimes(4);
    render.mockRejectedValueOnce(new Error('interrupted'));
    await expect(get('d')).rejects.toThrow('interrupted');
    await get('d');
    expect(render).toHaveBeenCalledTimes(6);
  } finally {
    await handle.close();
  }
});

it('recovers only intact posters across restarts and bounds the disk cache without evicting on backfill', async () => {
  const intake = await mkdtemp(join(tmpdir(), 'pantry-posters-'));
  const root = join(intake, '.preview-cache');
  const log = { warn: vi.fn() };
  const bytes = await sharp({ create: { width: 4, height: 4, channels: 3, background: 'green' } }).webp().toBuffer();
  const image = { bytes, mimeType: 'image/webp' };
  const start = () => createPosterStore(intake, log, 2 * (bytes.length + 32));
  try {
    const first = start();
    await first.write('a', image, false);
    const [name] = await readdir(root);
    const stored = await readFile(join(root, name));
    const restarted = start();
    expect(await restarted.read('a')).toEqual(image);
    await restarted.write('b', image, false);
    await restarted.write('c', image, true);
    expect(await restarted.read('c')).toBeUndefined();
    expect(await restarted.read('a')).toEqual(image);
    await restarted.write('c', image, false);
    expect(await restarted.read('b')).toBeUndefined();
    expect(await readdir(root)).toHaveLength(2);
    stored[stored.length - 1] ^= 1;
    await writeFile(join(root, name), stored);
    expect(await start().read('a')).toBeUndefined();
    expect(log.warn).toHaveBeenCalledOnce();
    await restarted.write('a', image, false);
    expect(await start().read('a')).toEqual(image);
  } finally { await rm(intake, { recursive: true, force: true }); }
});

it('keeps serving previews without following an unsafe cache directory or creating a missing intake mount', async () => {
  const intake = await mkdtemp(join(tmpdir(), 'pantry-cache-'));
  const handle = await open(new URL(import.meta.url), 'r');
  const warn = vi.fn();
  try {
    await symlink(intake, join(intake, '.preview-cache'));
    const cache = createPreviewCache();
    const image = { bytes: Buffer.from('preview'), mimeType: 'image/webp' };
    const stats = await handle.stat();
    for (const path of [intake, join(intake, 'offline')]) {
      expect(await cache(path, handle, stats, async () => image, createPosterStore(path, { warn }))).toBe(image);
    }
    expect(await readdir(intake)).toEqual(['.preview-cache']);
    expect(warn).toHaveBeenCalled();
  } finally {
    await handle.close();
    await rm(intake, { recursive: true, force: true });
  }
});

it('retries a busy publication and failed restart page, without duplicating queued work or spinning after stop', async () => {
  vi.useFakeTimers();
  const list = vi.fn().mockRejectedValueOnce(new Error('DB reconnecting'))
    .mockResolvedValue(['2']);
  const worker = previewQueue(list);
  const warm = vi.fn().mockRejectedValueOnce(new PreviewBusyError()).mockResolvedValue(undefined);
  try {
    worker.start(warm, () => true, { warn: vi.fn() });
    worker.enqueue('1');
    worker.enqueue('1');
    await vi.runAllTimersAsync();
    expect(warm.mock.calls).toEqual([['1', false], ['1', false], ['2', false]]);
    expect(list).toHaveBeenCalledTimes(2);
    worker.enqueue('3');
    await worker.stop();
    await vi.runAllTimersAsync();
    expect(warm).toHaveBeenCalledTimes(3);
  } finally {
    await worker.stop();
    vi.useRealTimers();
  }
});
