import { createHash } from 'node:crypto';
import type { FileHandle } from 'node:fs/promises';
import { setImmediate } from 'node:timers/promises';
import { maxModelColors, previewColors, type MeshColors } from '@print-pantry/contracts';

const maxMeshBytes = 32 * 1024 * 1024;
const maxAsciiBytes = 8 * 1024 * 1024;
const maxTriangles = 250_000;
const batchSize = 4096;
const headerBytes = 84;
const recordBytes = 50;
export const maxStlPreviewBytes = Math.min(maxMeshBytes, Math.max(maxAsciiBytes, headerBytes + recordBytes * maxTriangles));
export type Point = [number, number, number];
export type Triangle = [Point, Point, Point];

export class InvalidMeshError extends Error {}
export class MeshChangedError extends Error {}

export function binaryStlCount(header: Buffer, size: number): number | undefined {
  if (header.length < headerBytes) return;
  const count = header.readUInt32LE(80);
  return headerBytes + count * recordBytes === size ? count : undefined;
}

async function readExactly(file: FileHandle, buffer: Buffer, length: number, position: number) {
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await file.read(buffer, offset, length - offset, position + offset);
    if (!bytesRead) throw new MeshChangedError('Mesh changed during preview');
    offset += bytesRead;
  }
}

function validPoint([x, y, z]: Point) {
  return Math.abs(x) <= 1e9 && Math.abs(y) <= 1e9 && Math.abs(z) <= 1e9;
}

function binaryPoint(buffer: Buffer, offset: number): Point {
  return [buffer.readFloatLE(offset), buffer.readFloatLE(offset + 4), buffer.readFloatLE(offset + 8)];
}

// Compare complete triangle records, never a sampled preview. STL coordinates
// have no unit metadata. Equal bounds alone do not establish equal geometry.
export async function binaryStlEvidence(file: FileHandle, size: number) {
  if (size < headerBytes || size > maxMeshBytes) return;
  const header = Buffer.alloc(headerBytes);
  await readExactly(file, header, headerBytes, 0);
  const count = binaryStlCount(header, size);
  if (!count) return;
  const hash = createHash('sha256');
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  const buffer = Buffer.alloc(Math.min(count, batchSize) * recordBytes);
  for (let start = 0; start < count; start += batchSize) {
    const length = Math.min(count - start, batchSize) * recordBytes;
    await readExactly(file, buffer, length, headerBytes + start * recordBytes);
    hash.update(buffer.subarray(0, length));
    for (let offset = 0; offset < length; offset += recordBytes) {
      for (const at of [12, 24, 36]) {
        const point = binaryPoint(buffer, offset + at);
        if (!validPoint(point)) return;
        for (let axis = 0; axis < 3; axis++) {
          min[axis] = Math.min(min[axis], point[axis]);
          max[axis] = Math.max(max[axis], point[axis]);
        }
      }
    }
    await setImmediate();
  }
  return { count, digest: hash.digest('hex'), spans: max.map((v, i) => v - min[i]) };
}

function binaryTriangle(buffer: Buffer, offset: number): Triangle {
  return [binaryPoint(buffer, offset + 12), binaryPoint(buffer, offset + 24), binaryPoint(buffer, offset + 36)];
}

export function generatedTriangles(bytes: Buffer) {
  const count = binaryStlCount(bytes, bytes.length);
  if (!count || count > maxTriangles) throw new InvalidMeshError('Generated mesh is empty, incomplete or too large.');
  const triangles: Triangle[] = [];
  const low = [Infinity, Infinity, Infinity], high = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < count; i++) {
    const triangle = binaryTriangle(bytes, headerBytes + i * recordBytes);
    if (!triangle.every(validPoint)) throw new InvalidMeshError('Generated model has invalid coordinates.');
    for (const point of triangle) for (let axis = 0; axis < 3; axis++) {
      low[axis] = Math.min(low[axis], point[axis]);
      high[axis] = Math.max(high[axis], point[axis]);
    }
    triangles.push(triangle);
  }
  const dimensions = high.map((n, i) => n - low[i]);
  if (dimensions.some(n => n <= 0)) throw new InvalidMeshError('Generate a solid model with nonzero dimensions.');
  return { triangles, dimensions };
}

async function readBinary(file: FileHandle, count: number): Promise<Triangle[]> {
  if (count > maxTriangles) throw new InvalidMeshError('Mesh has too many triangles');
  const triangles: Triangle[] = [];
  const buffer = Buffer.alloc(Math.min(count, batchSize) * recordBytes);
  for (let start = 0; start < count; start += batchSize) {
    const length = Math.min(count - start, batchSize) * recordBytes;
    await readExactly(file, buffer, length, headerBytes + start * recordBytes);
    for (let offset = 0; offset < length; offset += recordBytes) {
      const triangle = binaryTriangle(buffer, offset);
      if (triangle.every(validPoint)) triangles.push(triangle);
    }
  }
  return triangles;
}

async function readAscii(file: FileHandle, size: number, colors?: MeshColors): Promise<Triangle[]> {
  if (size > maxAsciiBytes) throw new InvalidMeshError('ASCII mesh is too large for preview');
  const text = Buffer.alloc(size);
  await readExactly(file, text, size, 0);
  const ascii = text.toString('utf8');
  if (!/^\s*solid\b/i.test(ascii) || !/\bendsolid\b/i.test(ascii)) throw new InvalidMeshError('Invalid STL mesh');
  const triangles: Triangle[] = [];
  const vertices: Point[] = [];
  let count = 0;
  let slot = 0, newSolid = true, label = '';
  for (const match of ascii.matchAll(/^[ \t]*solid\b([^\r\n]*)|\bvertex\s+([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)\s+([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)\s+([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)/gim)) {
    if (match[1] !== undefined) {
      newSolid = true;
      label = match[1].trim().slice(0, 80);
      continue;
    }
    vertices.push([Number(match[2]), Number(match[3]), Number(match[4])]);
    if (vertices.length === 3) {
      if (++count > maxTriangles) throw new InvalidMeshError('Mesh has too many triangles');
      if (vertices.every(validPoint)) {
        triangles.push([vertices[0], vertices[1], vertices[2]]);
        if (colors) {
          if (newSolid) {
            slot = colors.palette.length;
            if (slot < maxModelColors) colors.palette.push({ label: label || `Part ${slot + 1}`, hex: previewColors[slot % previewColors.length] });
            else { slot = 0; colors.approximate = true; }
            newSolid = false;
          }
          colors.slots.push(slot);
        }
      }
      vertices.length = 0;
      if (count % batchSize === 0) await setImmediate();
    }
  }
  if (vertices.length) throw new InvalidMeshError('Incomplete STL triangle');
  return triangles;
}

export async function readStlGeometry(
  file: FileHandle, size: number, colored = false,
): Promise<{ triangles: Triangle[]; sampled: boolean; colors?: MeshColors }> {
  if (!Number.isSafeInteger(size) || size < headerBytes || size > maxMeshBytes) {
    throw new InvalidMeshError('Mesh is too large or incomplete for preview');
  }
  const header = Buffer.alloc(headerBytes);
  await readExactly(file, header, headerBytes, 0);
  const count = binaryStlCount(header, size);
  const colors: MeshColors | undefined = colored && count === undefined ? { palette: [], slots: [] } : undefined;
  const triangles = count !== undefined
    ? await readBinary(file, count)
    : await readAscii(file, size, colors);
  if (!triangles.length) throw new InvalidMeshError('Mesh has no usable triangles');
  return { triangles, sampled: false, ...(colors && colors.palette.length > 1 && { colors }) };
}
