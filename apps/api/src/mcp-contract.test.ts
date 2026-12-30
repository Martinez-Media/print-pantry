import Fastify, { type FastifySchema } from 'fastify';
import { Pool } from 'pg';
import { expect, it, vi } from 'vitest';
import { createAuth, tokenHash } from './auth.js';
import { mcpOperations } from './mcp-operations.js';
import { buildServer } from './server.js';

vi.mock(import('./auth.js'), { spy: true });

// Exact exceptions, not prefixes: new endpoints in these groups still need review.
const apiOnly = [
  // Transport, health and browser authentication.
  'GET /mcp', 'POST /mcp', 'DELETE /mcp',
  'GET /health', 'GET /ready', 'GET /storage-health',
  'GET /auth/me', 'POST /auth/login', 'POST /auth/logout', 'POST /auth/setup', 'POST /auth/signup',
  // Account and provider administration, external AI calls and decisions.
  'GET /accounts', 'POST /accounts/invite', 'POST /accounts/:id/approve', 'POST /accounts/:id/decline',
  'POST /accounts/:id/revoke', 'GET /admin/ai', 'PUT /admin/ai/default', 'PUT /admin/ai/providers/:id',
  'DELETE /admin/ai/providers/:id', 'POST /admin/ai/providers/:id/models',
  'POST /library/reviews/:id/ai', 'POST /library/imports/:id/ai', 'POST /library/imports/:id/ai/apply',
  // Binary responses are not supported by the JSON adapter.
  'POST /requests/:id/preparation',
  'GET /customizations/:id/download', 'GET /customizations/:id/geometry',
  // Fixed-angle pixel masks are viewer-only, not source geometry or MCP payloads.
  'GET /catalog/assets/:id/print-preview',
  'GET /customizations/:id/preview',
  'GET /catalog/assets/:id/download', 'GET /catalog/assets/:id/geometry', 'GET /catalog/assets/:id/preview',
  'GET /catalog/projects/:id/edits/:editId/download', 'GET /catalog/projects/:id/preview',
  'GET /catalog/projects/:id/edits/:editId/files/:fileId',
  'GET /imports/:id/files/:uploadId/original', 'GET /library/imports/:id/files/:fileId/geometry',
  // Printer and material settings are read-only through MCP.
  'POST /printers', 'PUT /printers/:id', 'DELETE /printers/:id', 'POST /printers/:id/swatches',
  'POST /swatches', 'PUT /swatches/:id',
  // Storage administration, legacy scanning, migration and recovery.
  'GET /library/management', 'GET /library/legacy-scan', 'POST /library/legacy-scan',
  'PUT /library/legacy-boundaries', 'DELETE /library/legacy-boundaries',
  'GET /library/adoptions', 'POST /library/adoptions', 'GET /library/adoptions/:id',
  'GET /library/adoptions/:id/items', 'POST /library/adoptions/:id/commands',
  'GET /library/migrations/:id', 'POST /library/migrations/:id/cancel', 'POST /library/migrations/:id/projects/:projectId',
  'POST /library/reorganization-plans', 'GET /library/reorganization-plans/:id', 'POST /library/reorganization-plans/:id/migrate',
];

it('classifies every API route once and matches MCP discovery to the registered API', async () => {
  const server = Fastify();
  const routes = new Map<string, { schema: FastifySchema; guards: unknown[] }>();
  server.addHook('onRoute', ({ method, url, schema, onRequest, preHandler }) => {
    for (const verb of [method].flat()) {
      if (verb !== 'HEAD') routes.set(`${verb} ${url}`, { schema: schema ?? {}, guards: [onRequest, preHandler].flat() });
    }
  });
  const pool = new Pool();
  const actor = { id: 'operator', username: 'test', role: 'operator', canAccessSourceFiles: true };
  const token = 'a'.repeat(64);
  vi.spyOn(pool, 'query').mockImplementation(async () => ({ rows: [actor] }));
  try {
    buildServer(pool, {
      pool, secureCookie: true, indexer: { rescan: vi.fn(), getStatus: () => ({ running: false, lastScan: null }) },
      root: '/legacy', managedRoot: '/managed', importStorage: { intakeRoot: '/intake', managedRoot: '/managed' },
      mcpKey: { userId: actor.id, digest: Buffer.from(tokenHash(token), 'hex') },
    }, undefined, server);
    await server.ready();
    const auth = vi.mocked(createAuth).mock.results[0];
    if (auth.type !== 'return') throw new Error('Expected the API to register its authorization hooks');
    const mapped = mcpOperations.map(op => `${op.method} ${op.path}`);
    expect([...mapped, ...apiOnly].sort(), 'Review MCP exposure: update mcpOperations or the exact apiOnly exceptions')
      .toEqual([...routes.keys()].sort());
    expect(new Set(mcpOperations.map(op => op.name)).size, 'Duplicate MCP operation name').toBe(mapped.length);

    for (const op of mcpOperations) {
      const { schema, guards } = routes.get(`${op.method} ${op.path}`)!;
      expect(guards, op.name).toContain(op.operator ? auth.value.operatorOnly : auth.value.authenticate);
      const response = await server.inject({
        method: 'POST', url: '/mcp',
        headers: { authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream' },
        payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'discover', arguments: { operation: op.name } } },
      });
      const discovered = response.json().result?.structuredContent?.operation;
      expect(discovered, op.name).toMatchObject({ name: op.name, operator: op.operator, readOnly: op.readOnly });
      const { properties, required } = discovered.inputSchema;
      const names = op.path.split('/').filter(part => part.startsWith(':')).map(part => part.slice(1)).sort();
      expect(Object.keys(properties.params?.properties ?? {}).sort(), op.name).toEqual(names);
      expect((properties.params?.required ?? []).sort(), op.name).toEqual(names);
      expect(required.includes('params'), op.name).toBe(names.length > 0);
      expect(properties.query, op.name).toEqual(schema.querystring);
      expect(properties.body, op.name).toEqual(schema.body);
      expect(required.includes('body'), op.name).toBe(Boolean(schema.body));
      expect(required.includes('base64'), op.name).toBe(op.upload);
      if (schema.body) expect(properties.body.type, op.name).toBe('object');
      for (const field of Object.values<{ type: string }>(properties.query?.properties ?? {})) {
        expect(['string', 'number', 'integer', 'boolean'], op.name).toContain(field.type);
      }
    }
  } finally {
    await server.close();
    await pool.end();
  }
}, 20_000);
