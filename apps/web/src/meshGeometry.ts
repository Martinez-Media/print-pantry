import { maxModelColors, type ModelColor } from '@print-pantry/contracts';

export type Point3D = [number, number, number];
export type MeshGeometry = { triangles: [Point3D, Point3D, Point3D][]; sampled: boolean };
export type PreparedMesh = {
  colors?: { palette: ModelColor[]; slots: Uint8Array; approximate?: boolean };
  positions: Float32Array;
  dimensions: Point3D | null;
  sampled: boolean;
};

const maxFaces = 250_000;
export const maxMeshBytes = maxFaces * 9 * Float64Array.BYTES_PER_ELEMENT;
const maxColoredFaces = 350_000;
const metadataLimit = 64 * 1024;
export const maxColorMeshBytes = 4 + metadataLimit + maxColoredFaces * 73;

// A face-down inlay can be completely invisible from above the build plate.
export function hasBottomInlay(mesh: PreparedMesh) {
  if (!mesh.colors || mesh.colors.palette.length < 2 || mesh.sampled) return false;
  const bounds = mesh.colors.palette.map(() => ({ min: Infinity, max: -Infinity }));
  let bottom = Infinity, top = -Infinity;
  mesh.colors.slots.forEach((slot, face) => {
    const range = bounds[slot];
    for (let i = face * 9 + 2; i < face * 9 + 9; i += 3) {
      const z = mesh.positions[i];
      range.min = Math.min(range.min, z);
      range.max = Math.max(range.max, z);
      bottom = Math.min(bottom, z);
      top = Math.max(top, z);
    }
  });
  const height = top - bottom;
  return height > 0 && bounds.some(range => range.min <= bottom + height * .01 && range.max <= bottom + height * .15);
}

function normalize(length: number, read: (index: number) => number, sampled: boolean): PreparedMesh {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < length; i++) {
    const axis = i % 3;
    const coordinate = read(i);
    if (!Number.isFinite(coordinate) || Math.abs(coordinate) > 1e9) throw new Error('Invalid coordinate');
    min[axis] = Math.min(min[axis], coordinate);
    max[axis] = Math.max(max[axis], coordinate);
  }

  // Center in double precision before narrowing: translated assemblies may be far from the origin.
  const size = max.map((high, axis) => high - min[axis]) as Point3D;
  const span = Math.max(...size);
  if (size.filter(value => value > 0).length < 2) throw new Error('Empty mesh');
  const positions = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    const axis = i % 3;
    positions[i] = (read(i) - min[axis] - size[axis] / 2) / span;
  }
  return { positions, dimensions: sampled ? null : size, sampled };
}

export function unpackMesh(buffer: ArrayBuffer, sampled: string | null): PreparedMesh {
  if (!buffer.byteLength || buffer.byteLength > maxMeshBytes || buffer.byteLength % 72 ||
    (sampled !== '0' && sampled !== '1')) throw new Error('Invalid mesh response');
  const view = new DataView(buffer);
  return normalize(buffer.byteLength / 8, index => view.getFloat64(index * 8, true), sampled === '1');
}

export function unpackColorMesh(buffer: ArrayBuffer, sampled: string | null): PreparedMesh {
  if (buffer.byteLength < 4 || buffer.byteLength > maxColorMeshBytes || (sampled !== '0' && sampled !== '1')) {
    throw new Error('Invalid color mesh response');
  }
  const view = new DataView(buffer);
  const length = view.getUint32(0, true);
  const count = (buffer.byteLength - 4 - length) / 73;
  if (length > metadataLimit || !Number.isInteger(count) || count < 1 || count > maxColoredFaces) throw new Error('Invalid face count');
  const { palette, approximate } = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(new Uint8Array(buffer, 4, length)));
  const slots = new Uint8Array(buffer, 4 + length, count).slice();
  if (!Array.isArray(palette) || !palette.length || palette.length > maxModelColors ||
      palette.some(item => typeof item?.label !== 'string' || item.label.length > 80 ||
        typeof item.hex !== 'string' || !/^#[a-f\d]{6}$/i.test(item.hex)) || slots.some(slot => slot >= palette.length)) {
    throw new Error('Invalid model palette');
  }
  return { ...normalize(count * 9, i => view.getFloat64(4 + length + count + i * 8, true), sampled === '1'),
    colors: { palette, slots, approximate: approximate === true } };
}

export function prepareMesh(value: unknown): PreparedMesh {
  const { triangles, sampled } = (value ?? {}) as Partial<MeshGeometry>;
  if (!Array.isArray(triangles) || !triangles.length || triangles.length > maxFaces || typeof sampled !== 'boolean') {
    throw new Error('Unsupported mesh');
  }
  for (const triangle of triangles) {
    if (!Array.isArray(triangle) || triangle.length !== 3) throw new Error('Invalid triangle');
    for (const point of triangle) {
      if (!Array.isArray(point) || point.length !== 3) throw new Error('Invalid point');
    }
  }
  return normalize(triangles.length * 9, i => triangles[Math.floor(i / 9)][Math.floor(i / 3) % 3][i % 3], sampled);
}
