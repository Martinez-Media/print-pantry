import { open } from 'node:fs/promises';
import { expect, it, vi } from 'vitest';
import { createPreviewCache } from './preview-cache.js';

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
