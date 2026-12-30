import { describe, expect, it } from 'vitest';
import { renderScad } from './scad-render.js';

const entry = 'models/main.scad';
const source = (code: string, path = entry) => ({ path, bytes: Buffer.from(code) });

describe('isolated OpenSCAD rendering', () => {
  it('resolves relative includes and applies parameters to the binary STL vertices', async () => {
    const files = [
      source('include <../lib/shape.scad>\nsize=2; shape(size);'),
      source('module shape(n) { cube(n); }', 'lib/shape.scad'),
    ];
    for (const size of [2, 7]) {
      const stl = await renderScad(entry, files, size === 2 ? [] : ['-D', `size=${size}`]);
      expect(stl.readUInt32LE(80)).toBe(12);
      expect(stl.length).toBe(84 + 12 * 50);
      const x = [];
      for (let i = 96; i < stl.length; i += 50) {
        x.push(stl.readFloatLE(i), stl.readFloatLE(i + 12), stl.readFloatLE(i + 24));
      }
      expect(Math.max(...x)).toBe(size);
    }
  }, 20_000);

  it('renders extruded text with a bundled font and a Manifold union', async () => {
    const stl = await renderScad(entry, [source('cube(1); translate([2,0,0]) linear_extrude(1) text("Hi");')], []);
    expect(stl.readUInt32LE(80)).toBeGreaterThan(12);
  }, 20_000);

  it.each([
    ['include </etc/passwd>\ncube(1);', /dependency/],
    ['cube(1); missing_module();', /warning/],
    ['cube(1); import("unsupported.pdf");', /unsupported/],
    ['square(1);', /design/],
  ] as const)('rejects incomplete or unsupported geometry: %s', async (code, message) => {
    await expect(renderScad(entry, [source(code)], [])).rejects.toThrow(message);
  }, 20_000);

  it('rejects unsafe paths, malformed source and CLI options before rendering', async () => {
    await expect(renderScad(entry, [source('cube(1);'), source('', '../escape.scad')], [])).rejects.toThrow();
    await expect(renderScad(entry, [source('cube(1);\0cube(2);')], [])).rejects.toThrow(/input/);
    await expect(renderScad(entry, [source('cube(1);')], ['-o', 'other.stl'])).rejects.toThrow(/parameters/);
  });
});
