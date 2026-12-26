import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { colorMeshMediaType, meshMediaType, previewColors, type MeshColors } from '@print-pantry/contracts';
import type { Triangle } from './mesh-preview.js';
import type { Preview } from './preview-cache.js';

const compress = promisify(gzip);

export const singleColor = { label: 'Model', hex: previewColors[0] };

function packMesh(triangles: Triangle[], colors?: MeshColors) {
  const metadata = colors && Buffer.from(JSON.stringify({ palette: colors.palette, approximate: colors.approximate }));
  const bytes = Buffer.alloc(triangles.length * 9 * 8 + (metadata ? 4 + metadata.length + triangles.length : 0));
  let offset = 0;
  if (metadata && colors) {
    offset = bytes.writeUInt32LE(metadata.length);
    offset += metadata.copy(bytes, offset);
    bytes.set(colors.slots, offset);
    offset += triangles.length;
  }
  for (const triangle of triangles) {
    for (const [x, y, z] of triangle) {
      offset = bytes.writeDoubleLE(x, offset);
      offset = bytes.writeDoubleLE(y, offset);
      offset = bytes.writeDoubleLE(z, offset);
    }
  }
  return bytes;
}

export function meshResponse(request: FastifyRequest, reply: FastifyReply) {
  const colored = request.headers.accept === colorMeshMediaType;
  const binary = colored || request.headers.accept === meshMediaType;
  const gzipAccepted = request.headers['accept-encoding']?.split(',').some(entry => {
    const match = /^\s*gzip\s*(?:;\s*q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?\s*$/i.exec(entry);
    return match && (match[1] === undefined || Number(match[1]) > 0);
  }) ?? false;
  return {
    colored,
    variant: `mesh:${gzipAccepted}:${binary}:${colored}`,
    async encode(geometry: { triangles: Triangle[]; sampled: boolean; colors?: MeshColors }): Promise<Preview> {
      const colors = colored ? geometry.colors ?? { palette: [singleColor], slots: Array(geometry.triangles.length).fill(0) } : undefined;
      const payload = binary ? packMesh(geometry.triangles, colors) : Buffer.from(JSON.stringify(geometry));
      return {
        bytes: gzipAccepted ? await compress(payload, { level: 2 }) : payload,
        mimeType: colored ? colorMeshMediaType : binary ? meshMediaType : 'application/json',
        sampled: geometry.sampled,
      };
    },
    send(result: Preview) {
      reply.header('Vary', 'Accept, Accept-Encoding');
      if (binary) reply.header('X-Mesh-Sampled', result.sampled ? '1' : '0');
      if (gzipAccepted) reply.header('Content-Encoding', 'gzip');
      return reply.type(result.mimeType).send(result.bytes);
    },
  };
}
