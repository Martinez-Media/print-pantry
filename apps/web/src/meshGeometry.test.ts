import { expect, it } from 'vitest';
import { OrthographicCamera, Vector3 } from 'three';
import { fitCamera } from './MeshViewer.js';
import { hasBottomInlay, maxMeshBytes, prepareMesh, unpackColorMesh, unpackMesh } from './meshGeometry.js';

it('reveals thin face-down inlays but does not flip an upright painted model', () => {
  const mesh = prepareMesh({ sampled: false, triangles: [
    [[0, 0, 0], [3, 0, 10], [0, 3, 0]], [[0, 0, 0], [1, 0, 1], [0, 1, 0]],
  ] });
  const colors = { palette: [{ label: 'Frame', hex: '#000000' }, { label: 'Fill', hex: '#AA0011' }], slots: new Uint8Array([0, 1]) };
  expect(hasBottomInlay({ ...mesh, colors })).toBe(true);
  mesh.positions[14] = 0.1;
  expect(hasBottomInlay({ ...mesh, colors })).toBe(false);
});

it('unpacks colored geometry with byte-aligned slots and rejects invalid slot references', () => {
  const palette = [{ label: 'Body', hex: '#000000' }, { label: 'Inlay', hex: '#FC0102' }];
  const meta = new TextEncoder().encode(JSON.stringify({ palette }));
  const data = new Uint8Array(4 + meta.length + 73);
  new DataView(data.buffer).setUint32(0, meta.length, true);
  data.set(meta, 4);
  data[4 + meta.length] = 1;
  data.set(new Uint8Array(pack([0, 0, 0, 1, 0, 0, 0, 1, 0])), 5 + meta.length);
  const mesh = unpackColorMesh(data.buffer, '0');
  expect(mesh.colors?.palette).toEqual(palette);
  expect(mesh.colors?.slots).toEqual(new Uint8Array([1]));
  expect(mesh.dimensions).toEqual([1, 1, 0]);
  data[4 + meta.length] = 2;
  expect(() => unpackColorMesh(data.buffer, '0')).toThrow('Invalid model palette');
  expect(() => unpackColorMesh(data.buffer.slice(1), '0')).toThrow();
});

function pack(numbers: number[]) {
  const view = new DataView(new ArrayBuffer(numbers.length * 8));
  numbers.forEach((value, i) => view.setFloat64(i * 8, value, true));
  return view.buffer;
}

it('decodes little-endian doubles like legacy JSON, centering before reducing precision', () => {
  const triangle = [[999999999, 0, 0], [999999999.5, 0, 0], [999999999, 0.125, 0]];
  const packed = pack(triangle.flat());
  const result = unpackMesh(packed, '0');
  expect(result).toEqual(prepareMesh({ triangles: [triangle], sampled: false }));
  expect(result.dimensions).toEqual([0.5, 0.125, 0]);
  expect([...result.positions]).toEqual([-0.5, -0.125, 0, 0.5, -0.125, 0, -0.5, 0.125, 0]);
  expect(unpackMesh(packed, '1').dimensions).toBeNull();
  expect(prepareMesh({ triangles: [triangle], sampled: true }).dimensions).toBeNull();
});

it('supports a full 250,000 faces and rejects oversize, malformed or unbounded geometry', () => {
  const buffer = new ArrayBuffer(250_000 * 72);
  const view = new DataView(buffer);
  view.setFloat64(24, 2, true);
  view.setFloat64(56, 3, true);
  expect(unpackMesh(buffer, '0').positions.length).toBe(2_250_000);
  expect(() => unpackMesh(new ArrayBuffer(maxMeshBytes + 72), '0')).toThrow();
  expect(() => unpackMesh(new ArrayBuffer(71), '0')).toThrow();
  expect(() => unpackMesh(buffer, null)).toThrow();
  expect(() => unpackMesh(new ArrayBuffer(72), '0')).toThrow();
  for (const value of [NaN, Infinity, -1e10]) {
    view.setFloat64(0, value, true);
    expect(() => unpackMesh(buffer, '1')).toThrow();
  }
  expect(() => prepareMesh({ triangles: [[[0, 0], [0, 1, 0], [1, 0, 0]]], sampled: false })).toThrow();
});

it('fits every projected corner after rotation and portrait or wide resizing without resetting zoom', () => {
  const camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 8);
  camera.up.set(0, 0, 1);
  for (const aspect of [0.45, 1.65, 3]) {
    for (const direction of [[1, 1, 1], [0, -1, 0], [0, -0.00001, 1]]) {
      camera.position.fromArray(direction).setLength(3);
      camera.lookAt(0, 0, 0);
      camera.zoom = 1;
      fitCamera(camera, new Vector3(1, 0.2, 0.05), aspect);
      for (const x of [-0.5, 0.5]) for (const y of [-0.1, 0.1]) for (const z of [-0.025, 0.025]) {
        const corner = new Vector3(x, y, z).project(camera);
        expect(Math.max(Math.abs(corner.x), Math.abs(corner.y))).toBeLessThan(0.87);
        expect(Math.abs(corner.z)).toBeLessThan(1);
      }
      camera.zoom = 2;
      fitCamera(camera, new Vector3(1, 0.2, 0.05), 1 / aspect);
      expect(camera.zoom).toBe(2);
    }
  }
});
