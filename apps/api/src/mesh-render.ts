import { setImmediate } from 'node:timers/promises';
import sharp from 'sharp';
import { InvalidMeshError, type Triangle } from './mesh-preview.js';

const side = 1280;
const margin = 0.07;

// Orthographic view from above, with Z up. Store depth in screen units so
// that small recesses get the same shading regardless of the model's units.
type Angle = 'front' | 'bottom' | 'top' | 'back';

async function project(triangles: Triangle[], angle?: Angle) {
  const vertices = new Float64Array(triangles.length * 9);
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
  let offset = 0;
  for (let i = 0; i < triangles.length; i++) {
    if (i && i % 16384 === 0) await setImmediate();
    for (const [x, y, z] of triangles[i]) {
      const horizontal = angle === 'back' ? -x : x;
      const height = angle === 'back' ? y : -y;
      const u = angle ? horizontal : (y - x) / Math.SQRT2;
      const v = angle === 'bottom' ? y : angle === 'top' ? -y : angle ? (height - 3 * z) / Math.sqrt(10) : (x + y - 2 * z) / Math.sqrt(6);
      vertices[offset++] = u;
      vertices[offset++] = v;
      vertices[offset++] = angle === 'bottom' ? -z : angle === 'top' ? z : angle ? (3 * height + z) / Math.sqrt(10) : (x + y + z) / Math.sqrt(3);
      left = Math.min(left, u);
      right = Math.max(right, u);
      top = Math.min(top, v);
      bottom = Math.max(bottom, v);
    }
  }
  const scale = side * (1 - 2 * margin) / Math.max(right - left, bottom - top);
  if (!Number.isFinite(scale)) throw new InvalidMeshError('Mesh has no visible surface');
  const centerX = (left + right) / 2, centerY = (top + bottom) / 2;
  const centerZ = vertices[2];
  for (let i = 0; i < vertices.length; i += 3) {
    vertices[i] = (vertices[i] - centerX) * scale + side / 2;
    vertices[i + 1] = (vertices[i + 1] - centerY) * scale + side * .49;
    vertices[i + 2] = (vertices[i + 2] - centerZ) * scale;
  }
  return { vertices, floor: side * .49 + (bottom - top) * scale / 2 };
}

async function rasterize(vertices: Float64Array, slots?: number[]) {
  const depth = new Float32Array(side * side).fill(-Infinity);
  const light = new Uint8Array(side * side);
  const regions = slots && new Uint8Array(side * side);
  // Bound overdraw as well as face count: a small file can repeat an
  // entire screen-sized triangle thousands of times.
  let budget = 64_000_000, batch = 0;
  for (let i = 0; i < vertices.length; i += 9) {
    let a = i, b = i + 3, c = i + 6;
    if (vertices[a + 1] > vertices[b + 1]) [a, b] = [b, a];
    if (vertices[b + 1] > vertices[c + 1]) [b, c] = [c, b];
    if (vertices[a + 1] > vertices[b + 1]) [a, b] = [b, a];
    const ax = vertices[a], ay = vertices[a + 1], az = vertices[a + 2];
    const bx = vertices[b], by = vertices[b + 1], bz = vertices[b + 2];
    const cx = vertices[c], cy = vertices[c + 1], cz = vertices[c + 2];
    const ux = bx - ax, uy = by - ay, uz = bz - az;
    const vx = cx - ax, vy = cy - ay, vz = cz - az;
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    if (Math.abs(nz) < 1e-9) continue;
    const normal = Math.hypot(nx, ny, nz) * Math.sign(nz);
    const key = Math.max(0, (-.48 * nx - .74 * ny + .47 * nz) / normal);
    const rim = Math.max(0, (.85 * nx - .45 * ny + .15 * nz) / normal);
    const intensity = Math.round(160 * (.56 + .57 * key + .18 * rim));
    // Intersect the long edge and one short edge per scanline. Long thin
    // facets (especially sliced toolpaths) have very large empty bounding boxes.
    for (let y = Math.ceil(ay); y <= cy; y++) {
      const start = ax + (y - ay) * vx / vy;
      const end = y < by || by === cy
        ? ax + (y - ay) * ux / uy
        : bx + (y - by) * (cx - bx) / (cy - by);
      const x0 = Math.ceil(Math.min(start, end) - 1e-7);
      const x1 = Math.floor(Math.max(start, end) + 1e-7);
      const work = 1 + (x1 - x0 + 1);
      budget -= work;
      if (budget < 0) throw new InvalidMeshError('Mesh exceeds the preview work limit');
      batch += work;
      if (batch > 1_000_000) {
        await setImmediate();
        batch = 0;
      }
      const row = y * side;
      for (let x = x0; x <= x1; x++) {
        const z = az - ((x - ax) * nx + (y - ay) * ny) / nz;
        if (z > depth[row + x]) {
          depth[row + x] = z;
          light[row + x] = intensity;
          if (regions && slots) regions[row + x] = slots[i / 9] + 1;
        }
      }
    }
  }
  return { depth, light, regions };
}

// The client can recolor a fixed projection, never the source vertices or depth buffer.
export async function renderColorMask(triangles: Triangle[], slots: number[], angle: Angle, relief = false) {
  const { vertices } = await project(triangles, angle);
  const { light, regions, depth } = await rasterize(vertices, slots);
  const pixels = Buffer.alloc(640 * 640 * 3);
  const neighbors = [-2, 2, -2 * side, 2 * side, -5, 5, -5 * side, 5 * side];
  for (let i = 0; i < 640 * 640; i++) {
    const p = Math.floor(i / 640) * 2 * side + (i % 640) * 2;
    pixels[i * 3] = regions![p];
    let shade = 1;
    // Give top-down lettering a dark recess and a narrow highlight on the raised side.
    if (relief && light[p]) {
      let shadow = 0, highlight = 0;
      for (const offset of neighbors) {
        if (!light[p + offset]) continue;
        const delta = depth[p + offset] - depth[p];
        if (delta > 1) shadow += .24;
        if (delta < -1) highlight += .12;
      }
      shade = shadow ? Math.max(.32, 1 - shadow) : 1 + Math.min(.28, highlight);
    }
    pixels[i * 3 + 1] = Math.round(light[p] * shade);
  }
  return sharp(pixels, { raw: { width: 640, height: 640, channels: 3 } }).png().toBuffer();
}

export async function renderMesh(triangles: Triangle[], size: 640 | 960) {
  const { vertices, floor } = await project(triangles);
  const { depth, light } = await rasterize(vertices);
  const rgba = Buffer.alloc(side * side * 4);
  let visible = false;
  const offsets = [-side, side, -1, 1, -side - 1, -side + 1, side - 1, side + 1];
  for (let y = 0; y < side; y++) {
    if (y % 128 === 0) await setImmediate();
    const shadow = 38 * Math.exp(-(((y - floor - 3) / 34) ** 2));
    for (let x = 0; x < side; x++) {
      const pixel = y * side + x, index = pixel * 4;
      if (!light[pixel]) {
        if (shadow >= 1) {
          rgba[index + 3] = Math.round(shadow * Math.exp(-(((x - side / 2) / 283) ** 2)));
        }
        continue;
      }
      visible = true;
      let shade = 1;
      for (const offset of offsets) {
        const gap = depth[pixel + offset * 12] - depth[pixel];
        if (gap > 10 && gap < 144) shade -= .036;
      }
      const value = light[pixel] * shade / 160;
      rgba[index] = Math.round(134 * value);
      rgba[index + 1] = Math.round(166 * value);
      rgba[index + 2] = Math.round(141 * value);
      rgba[index + 3] = 255;
    }
  }
  if (!visible) throw new InvalidMeshError('Mesh has no visible surface');
  return sharp(rgba, { raw: { width: side, height: side, channels: 4 } })
    .resize(size, size).webp({ quality: 90, effort: 2 }).toBuffer();
}
