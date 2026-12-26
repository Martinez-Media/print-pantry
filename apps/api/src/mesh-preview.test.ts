import { mkdtemp, open, rm, writeFile, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { InvalidMeshError, MeshChangedError, readStlGeometry } from './mesh-preview.js';

async function withMesh(bytes: Buffer, check: (handle: FileHandle) => Promise<void>) {
  const root = await mkdtemp(join(process.cwd(), '.pp-stl-'));
  try {
    const file = join(root, 'part.stl');
    await writeFile(file, bytes);
    const handle = await open(file);
    try { await check(handle); }
    finally { await handle.close(); }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

it('decodes every binary STL face through the limit in batches, even with a solid header', async () => {
  const count = 250_000;
  const bytes = Buffer.alloc(84 + 50 * count);
  bytes.write('solid part');
  bytes.writeUInt32LE(count, 80);
  for (let i = 0; i < count; i++) {
    bytes.writeFloatLE(i, 96 + i * 50);
    bytes.writeFloatLE(1, 112 + i * 50);
    bytes.writeFloatLE(-2, 128 + i * 50);
  }
  await withMesh(bytes, async (handle) => {
    const reads = vi.spyOn(handle, 'read');
    const { triangles, sampled } = await readStlGeometry(handle, bytes.length);
    expect(reads.mock.calls.length).toBeLessThan(500);
    expect(sampled).toBe(false);
    expect(triangles).toHaveLength(count);
    expect(triangles.every(([a], i) => a[0] === i)).toBe(true);
    expect(triangles.at(-1)).toEqual([[count - 1, 0, 0], [0, 1, 0], [0, 0, -2]]);
  });
});

it('keeps named ASCII solids independently recolorable without splitting binary facets', async () => {
  const facet = 'vertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0';
  const bytes = Buffer.from(`solid Frame\n${facet}\nendsolid Frame\nsolid Text\n${facet}\nendsolid Text`);
  await withMesh(bytes, async handle => {
    const { colors } = await readStlGeometry(handle, bytes.length, true);
    expect(colors?.slots).toEqual([0, 1]);
    expect(colors?.palette.map(color => color.label)).toEqual(['Frame', 'Text']);
    expect(colors?.palette[0].hex).not.toBe(colors?.palette[1].hex);
  });
});

it('retains ASCII STL faces beyond the former sample limit in file order', async () => {
  const facet = 'facet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\n';
  const last = facet.replace('vertex 0 1 0', 'vertex 0 2.5e1 -1');
  const bytes = Buffer.from(`solid part\n${facet.repeat(75_000)}${last}endsolid part`);
  await withMesh(bytes, async (handle) => {
    const { triangles, sampled } = await readStlGeometry(handle, bytes.length);
    expect(sampled).toBe(false);
    expect(triangles).toHaveLength(75_001);
    expect(triangles.at(-1)).toEqual([[0, 0, 0], [1, 0, 0], [0, 25, -1]]);
  });
});

it('rejects excessive, truncated and unusable binary meshes', async () => {
  const bytes = Buffer.alloc(134);
  bytes.writeUInt32LE(1, 80);
  bytes.writeFloatLE(NaN, 96);
  await withMesh(bytes, async (handle) => {
    await expect(readStlGeometry(handle, bytes.length)).rejects.toThrow('no usable triangles');
    await expect(readStlGeometry(handle, 33 * 1024 * 1024)).rejects.toThrow('too large');
    await expect(readStlGeometry(handle, 10)).rejects.toThrow(InvalidMeshError);
  });
  await withMesh(bytes.subarray(0, -1), async (handle) => {
    await expect(readStlGeometry(handle, bytes.length)).rejects.toThrow(MeshChangedError);
  });
  bytes.writeUInt32LE(250_001, 80);
  await withMesh(bytes, async (handle) => {
    await expect(readStlGeometry(handle, 84 + 50 * 250_001)).rejects.toThrow('too many triangles');
  });
});

it('rejects incomplete ASCII faces and enforces the ASCII byte budget', async () => {
  const bytes = Buffer.from(`solid part\n${'vertex 0 0 0\n'.repeat(5)}endsolid part`);
  await withMesh(bytes, async (handle) => {
    await expect(readStlGeometry(handle, bytes.length)).rejects.toThrow('Incomplete STL triangle');
    await expect(readStlGeometry(handle, 8 * 1024 * 1024 + 1)).rejects.toThrow('ASCII mesh is too large');
  });
});
