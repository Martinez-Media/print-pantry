import type { Stats } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { MeshChangedError } from './mesh-preview.js';
import type { createPosterStore } from './poster-store.js';

export type Preview = { bytes: Buffer; mimeType: string; sampled?: boolean };

function identity(stats: Stats) {
  return `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}`;
}

export function previewKey(variant: string, stats: Stats) {
  return `${variant}:${identity(stats)}`;
}

// Per server, after authorization and safe file open. Never let concurrent
// misses duplicate a render. Geometry stays in memory only.
export function createPreviewCache(maxBytes = 64 * 1024 * 1024, maxEntries = 512) {
  const ready = new Map<string, Preview>();
  const pending = new Map<string, Promise<Preview>>();
  let bytes = 0;
  return async (variant: string, handle: FileHandle, stats: Stats, render: () => Promise<Preview>,
    disk?: ReturnType<typeof createPosterStore>, backfill = false) => {
    const key = previewKey(variant, stats);
    const hit = ready.get(key);
    if (hit) {
      ready.delete(key);
      ready.set(key, hit);
      return hit;
    }
    const running = pending.get(key);
    if (running) return running;
    const task = (async () => {
      const saved = await disk?.read(key);
      const result = saved ?? await render();
      if (identity(await handle.stat()) !== identity(stats)) throw new MeshChangedError('File changed during preview');
      if (!saved) await disk?.write(key, result, backfill);
      if (result.bytes.length > maxBytes) return result;
      ready.set(key, result);
      bytes += result.bytes.length;
      while (bytes > maxBytes || ready.size > maxEntries) {
        const oldest = ready.keys().next().value!;
        bytes -= ready.get(oldest)!.bytes.length;
        ready.delete(oldest);
      }
      return result;
    })();
    pending.set(key, task);
    try {
      return await task;
    } finally {
      pending.delete(key);
    }
  };
}
