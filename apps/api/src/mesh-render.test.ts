import sharp from 'sharp';
import { expect, it } from 'vitest';
import { renderColorMask, renderMesh } from './mesh-render.js';
import type { Triangle } from './mesh-preview.js';

it('makes shallow lettering visible from above without recoloring or outlining the whole plate', async () => {
  const faces: Triangle[] = [
    [[0, 0, 0], [100, 0, 0], [0, 100, 0]], [[100, 0, 0], [100, 100, 0], [0, 100, 0]],
    [[50, 25, .5], [75, 50, .5], [50, 75, .5]],
  ];
  const mask = await sharp(await renderColorMask(faces, [0, 0, 0], 'top', true)).raw().toBuffer();
  const shade = (x: number) => mask[(320 * 640 + x) * 3 + 1];
  expect(shade(319)).toBeLessThan(shade(300) * .6);
  expect(shade(320)).toBeGreaterThan(shade(300) * 1.2);
  expect(shade(330)).toBe(shade(300));
  expect(shade(45)).toBe(shade(300));
  expect(mask[(320 * 640 + 319) * 3]).toBe(1);
});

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
