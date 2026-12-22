import sharp from 'sharp';
import { expect, it } from 'vitest';
import { renderMesh } from './mesh-render.js';
import type { Triangle } from './mesh-preview.js';

it('fills every interior pixel of a tessellated surface without clipping its silhouette', async () => {
  const faces: Triangle[] = [];
  for (let i = 0; i < 80; i++) {
    for (let j = 0; j < 80; j++) {
      faces.push([[i, j, 0], [i + 1, j, 0], [i, j + 1, 0]],
        [[i + 1, j, 0], [i + 1, j + 1, 0], [i, j + 1, 0]]);
    }
  }
  const pixels = await sharp(await renderMesh(faces, 640)).extractChannel('alpha').raw().toBuffer();
  const interior = [];
  for (let y = 250; y < 375; y++) interior.push(...pixels.subarray(y * 640 + 200, y * 640 + 440));
  expect(Math.min(...interior)).toBeGreaterThan(250);
  for (let y = 0; y < 640; y++) {
    expect(pixels[y * 640]).toBe(0);
    expect(pixels[y * 640 + 639]).toBe(0);
  }
});

it('occludes a rear face regardless of triangle order and rejects degenerate meshes', async () => {
  const front: Triangle = [[0, 0, 0], [4, 0, 0], [0, 4, 0]];
  const back: Triangle = [[-3, -3, -3], [-1, -3, -3], [-2, 0, -2]];
  const image = await renderMesh([front], 640);
  for (const faces of [[front, back], [back, front]]) expect((await renderMesh(faces, 640)).equals(image)).toBe(true);
  await expect(renderMesh([[[0, 0, 0], [1, 0, 0], [2, 0, 0]]], 640)).rejects.toThrow('no visible surface');
});
