import { meshMediaType } from '@print-pantry/contracts';
import { maxMeshBytes, prepareMesh, unpackMesh } from './meshGeometry.js';

self.onmessage = async ({ data: url }: MessageEvent<string>) => {
  try {
    const response = await fetch(url, { mode: 'same-origin', credentials: 'same-origin', headers: { Accept: meshMediaType } });
    if (!response.ok) throw new Error('Preview unavailable');
    const packed = response.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() === meshMediaType;
    if (packed && Number(response.headers.get('Content-Length')) > maxMeshBytes) throw new Error('Mesh too large');
    const mesh = packed
      ? unpackMesh(await response.arrayBuffer(), response.headers.get('X-Mesh-Sampled'))
      : prepareMesh(await response.json());
    self.postMessage(mesh, { transfer: [mesh.positions.buffer] });
  } catch {
    self.postMessage(null);
  }
};
