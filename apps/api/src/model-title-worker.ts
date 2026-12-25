import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import { importSource, InvalidSourceUrlError } from './import-sources.js';
import { lookupModelTitle } from './model-title.js';

// Run without database credentials, storage mounts or a published port.
export function titleWorker() {
  const server = Fastify({ bodyLimit: 4096, ajv: { customOptions: { removeAdditional: false, coerceTypes: false } } });
  server.get('/health', async () => ({ status: 'ok' }));
  server.post<{ Body: { url: string } }>('/title', {
    schema: { body: {
      type: 'object', additionalProperties: false, required: ['url'],
      properties: { url: { type: 'string', maxLength: 2048 } },
    } },
  }, async (request, reply) => {
    try {
      const source = importSource(request.body.url);
      if (!source.modelId || source.provider === 'other' || source.canonicalUrl !== request.body.url) {
        return reply.code(400).send({ error: 'Expected a canonical model URL' });
      }
      return { title: await lookupModelTitle(source) };
    } catch (error) {
      if (error instanceof InvalidSourceUrlError) return reply.code(400).send({ error: 'Invalid model URL' });
      return reply.code(502).send({ error: 'Model page unavailable' });
    }
  });
  return server;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  await titleWorker().listen({ host: '0.0.0.0', port: 3001 });
}
