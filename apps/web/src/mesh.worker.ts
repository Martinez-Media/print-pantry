import { colorMeshMediaType, meshMediaType } from '@print-pantry/contracts';
import { maxColorMeshBytes, prepareMesh, unpackColorMesh, unpackMesh } from './meshGeometry.js';

self.onmessage = async ({ data: url }: MessageEvent<string>) => {
  try {
    const response = await fetch(url, { mode: 'same-origin', credentials: 'same-origin', headers: { Accept: colorMeshMediaType } });
    if (!response.ok) throw new Error('Preview unavailable');
    const type = response.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase();
    if (Number(response.headers.get('Content-Length')) > maxColorMeshBytes) throw new Error('Mesh too large');
    const mesh = type === colorMeshMediaType
      ? unpackColorMesh(await response.arrayBuffer(), response.headers.get('X-Mesh-Sampled'))
      : type === meshMediaType
        ? unpackMesh(await response.arrayBuffer(), response.headers.get('X-Mesh-Sampled'))
        : prepareMesh(await response.json());
    self.postMessage(mesh, { transfer: [mesh.positions.buffer, ...(mesh.colors ? [mesh.colors.slots.buffer] : [])] });
  } catch {
    self.postMessage(null);
  }
};
