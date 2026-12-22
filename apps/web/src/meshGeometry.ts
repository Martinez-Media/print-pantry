export type Point3D = [number, number, number];
export type MeshGeometry = { triangles: [Point3D, Point3D, Point3D][]; sampled: boolean };
export type PreparedMesh = {
  positions: Float32Array;
  dimensions: Point3D | null;
  sampled: boolean;
};

const maxFaces = 250_000;
export const maxMeshBytes = maxFaces * 9 * Float64Array.BYTES_PER_ELEMENT;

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
