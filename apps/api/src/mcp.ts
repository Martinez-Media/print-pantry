import { timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { FastifyInstance, FastifyRequest, FastifySchema } from 'fastify';
import type { Pool } from 'pg';
import { tokenHash, type User, type createAuth } from './auth.js';
import { uuid } from './print-core.js';
import { mcpOperations } from './mcp-operations.js';

export interface McpKey {
  userId: string;
  digest: Buffer;
}

export async function loadMcpKey(path: string | undefined): Promise<McpKey | undefined> {
  if (!path) return undefined;
  const [userId, hash, ...extra] = (await readFile(path, 'utf8')).trim().split(/\r?\n/);
  if (!new RegExp(uuid).test(userId) || !/^[a-f0-9]{64}$/.test(hash ?? '') || extra.length) {
    throw new Error('MCP API key file must contain an account UUID and a lowercase SHA-256 hash on separate lines');
  }
  return { userId, digest: Buffer.from(hash, 'hex') };
}

const text = { type: 'string' } as const;
const uploadLimit = 4 * 1024 * 1024;
const maxUploadChars = Math.ceil(uploadLimit / 3) * 4;
const bodyLimit = 8 * 1024 * 1024;

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function permitsOnly(value: Record<string, unknown>, keys: string[]) {
  return Object.keys(value).every(key => keys.includes(key));
}

function result(value: Record<string, unknown>, isError = false): CallToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(value) }],
    structuredContent: value,
    ...(isError && { isError }),
  };
}

function failure(message: string, status: number) {
  return result({ error: message, status }, true);
}

function pathInputs(path: string) {
  return [...path.matchAll(/:([a-zA-Z][a-zA-Z0-9]*)/g)].map(([, name]) => name);
}

export function registerMcp(server: FastifyInstance, pool: Pick<Pool, 'query'>,
  auth: ReturnType<typeof createAuth>, key: McpKey, publicOrigin?: string) {
  const routes = new Map<string, FastifySchema>();
  server.addHook('onRoute', ({ method, url, schema }) => {
    for (const verb of Array.isArray(method) ? method : [method]) routes.set(`${verb} ${url}`, schema ?? {});
  });
  const host = new URL(publicOrigin ?? 'http://localhost:3000').host;
  const actors = new WeakMap<FastifyRequest, User>();
  const groups = [...new Set(mcpOperations.map(({ name }) => name.split('.')[0]))];
  const tools = [
    { name: 'discover', description: 'Find Print Pantry operations (catalog, prints, workspace, imports). Pass an exact operation name to get its input schema.',
      inputSchema: { type: 'object' as const, additionalProperties: false,
        properties: { group: { enum: groups }, query: { ...text, maxLength: 120 }, operation: text } },
      annotations: { readOnlyHint: true, openWorldHint: false } },
    { name: 'execute', description: 'Run a named Print Pantry operation. First use discover with the exact operation name to get its input schema and access requirements.',
      inputSchema: { type: 'object' as const, additionalProperties: false, required: ['operation'],
        properties: { operation: text, input: { type: 'object' } } } },
  ];

  server.route({
    method: ['GET', 'POST', 'DELETE'], url: '/mcp', exposeHeadRoute: false, bodyLimit,
    async onRequest(request, reply) {
      const origin = request.headers.origin;
      const allowedHost = publicOrigin ? request.headers.host === host :
        /^(?:localhost|127\.0\.0\.1|\[::1\])(?::[0-9]{1,5})?$/.test(request.headers.host ?? '');
      if (!allowedHost || (origin !== undefined && origin !== publicOrigin)) {
        return reply.code(403).send({ error: 'Request origin or host is not allowed' });
      }
      const bearer = /^Bearer ([a-fA-F0-9]{64})$/i.exec(request.headers.authorization ?? '')?.[1];
      const deny = () => reply.header('WWW-Authenticate', 'Bearer realm="Print Pantry"').code(401).send({ error: 'Valid MCP API key required' });
      reply.header('Cache-Control', 'private, no-store');
      if (!bearer || !timingSafeEqual(Buffer.from(tokenHash(bearer), 'hex'), key.digest)) return deny();
      if (request.method !== 'POST') {
        return reply.header('Allow', 'POST').code(405).send({ error: 'Use POST; this server does not open MCP event streams' });
      }
      const { rows: [actor] } = await pool.query<User>(
        `SELECT id, username, role, (role = 'operator' OR can_access_source_files) AS "canAccessSourceFiles"
         FROM users WHERE id = $1 AND disabled_at IS NULL`, [key.userId]);
      if (!actor) return deny();
      actors.set(request, actor);
    },
    async handler(request, reply) {
      const actor = actors.get(request);
      if (!actor) throw new Error('MCP authenticated actor missing');
      const protocol = new Server({ name: 'print-pantry', version: '1.0.0' }, { capabilities: { tools: {} } });
      const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
      protocol.setRequestHandler(ListToolsRequestSchema, () => ({ tools }));
      protocol.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
        const args = params.arguments ?? {};
        const available = mcpOperations.filter(op => routes.has(`${op.method} ${op.path}`) &&
          (!op.operator || actor.role === 'operator'));
        const op = available.find(op => op.name === args.operation);
        if (params.name === 'discover') {
          if (!permitsOnly(args, ['operation', 'group', 'query']) ||
            (args.operation !== undefined && (typeof args.operation !== 'string' || Object.keys(args).length !== 1)) ||
            (args.group !== undefined && !groups.some(group => group === args.group)) ||
            (args.query !== undefined && (typeof args.query !== 'string' || args.query.length > 120))) {
            return failure('Pass an exact operation name, or filter the operation list by group and query', 400);
          }
          if (args.operation === undefined) {
            const terms = typeof args.query === 'string' ? args.query.toLowerCase().trim().split(/\s+/) : [];
            return result({ operations: available.filter(op =>
              (args.group === undefined || op.name.startsWith(`${args.group}.`)) &&
              terms.every(term => `${op.name} ${op.description}`.toLowerCase().includes(term)))
              .map(({ name, description, readOnly }) => ({ name, description, readOnly })) });
          }
          if (!op) return failure('Operation unavailable for this account', 404);
          const schema = routes.get(`${op.method} ${op.path}`);
          const names = pathInputs(op.path);
          const params = object(schema?.params) && object(schema.params.properties) ? schema.params.properties : {};
          const properties = {
            ...(names.length ? { params: {
              ...(object(schema?.params) ? schema.params : {}),
              type: 'object', required: names, additionalProperties: false,
              properties: Object.fromEntries(names.map(name => [name, params[name] ?? text])),
            } } : {}),
            ...(schema?.querystring ? { query: schema.querystring } : {}),
            ...(schema?.body && !op.upload ? { body: schema.body } : {}),
            ...(op.upload ? { base64: { ...text, minLength: 4, maxLength: maxUploadChars, contentEncoding: 'base64' } } : {}),
          };
          const queryRequired = object(schema?.querystring) && Array.isArray(schema.querystring.required) && schema.querystring.required.length > 0;
          return result({ operation: {
            name: op.name, description: op.description, operator: op.operator, readOnly: op.readOnly,
            inputSchema: { type: 'object', additionalProperties: false, properties,
              required: [...(names.length ? ['params'] : []),
                ...(queryRequired ? ['query'] : []), ...(op.upload ? ['base64'] : schema?.body ? ['body'] : [])] },
          } });
        }
        if (params.name !== 'execute') return failure('Unknown tool', 404);
        if (!permitsOnly(args, ['operation', 'input']) || typeof args.operation !== 'string') {
          return failure('Provide an operation name and its input object', 400);
        }
        if (!op) return failure('Operation unavailable for this account', 404);
        const input = args.input === undefined ? {} : args.input;
        const schema = routes.get(`${op.method} ${op.path}`);
        if (!object(input) || !permitsOnly(input, ['params', ...(schema?.querystring ? ['query'] : []),
          ...(op.upload ? ['base64'] : schema?.body ? ['body'] : [])])) {
          return failure('Use only the input fields described by discover', 400);
        }
        const names = pathInputs(op.path);
        const path = input.params === undefined ? {} : input.params;
        if (!object(path) || !permitsOnly(path, names) || names.some(name => {
          const value = path[name];
          return typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(value);
        })) return failure('Provide valid IDs in input.params', 400);
        const url = op.path.replace(/:([a-zA-Z][a-zA-Z0-9]*)/g, (_, name: string) => String(path[name]));
        const query = new URLSearchParams();
        if (input.query !== undefined) {
          if (!object(input.query)) return failure('input.query must be an object', 400);
          for (const [name, value] of Object.entries(input.query)) {
            if (!['string', 'number', 'boolean'].includes(typeof value)) return failure('Use scalar query values', 400);
            query.set(name, String(value));
          }
        }
        let payload: Record<string, unknown> | Buffer | undefined;
        if (op.upload) {
          const base64 = input.base64;
          if (typeof base64 !== 'string' || !base64.length || base64.length > maxUploadChars) {
            return failure('Provide base64 file content (up to 4 MiB decoded)', 400);
          }
          payload = Buffer.from(base64, 'base64');
          if (payload.length > uploadLimit || payload.toString('base64') !== base64) {
            return failure('Provide canonical padded base64 file content (up to 4 MiB decoded)', 400);
          }
        } else if (input.body !== undefined) {
          if (!object(input.body)) return failure('input.body must be an object', 400);
          payload = input.body;
        }

        const response = await auth.injectAsMcpUser(actor, op.path, {
          method: op.method, url: `${url}${query.size ? `?${query}` : ''}`, payload,
          headers: { ...(publicOrigin && { host, origin: publicOrigin }),
            ...(op.upload && { 'content-type': 'application/octet-stream' }) },
        });
        if (response.statusCode >= 500) {
          request.log.warn({ operation: op.name, status: response.statusCode }, 'Print Pantry MCP operation failed');
          return failure('Print Pantry could not complete this operation; check server logs', response.statusCode);
        }
        const data: unknown = response.body && response.headers['content-type']?.includes('application/json') ? response.json() : null;
        if (response.statusCode >= 300) {
          return result({ ...(object(data) ? data : { error: 'Print Pantry rejected this operation' }), status: response.statusCode }, true);
        }
        return result({ status: response.statusCode, data });
      });
      await protocol.connect(transport);
      try {
        const headers = new Headers();
        for (const name of ['accept', 'content-type', 'mcp-protocol-version']) {
          const value = request.headers[name];
          if (typeof value === 'string') headers.set(name, value);
        }
        const response = await transport.handleRequest(new Request(`${publicOrigin ?? `http://${host}`}/mcp`, {
          method: 'POST', headers,
        }), { parsedBody: request.body });
        for (const [name, value] of response.headers) reply.header(name, value);
        return reply.code(response.status).header('Cache-Control', 'private, no-store')
          .send(response.body ? await response.text() : undefined);
      } finally {
        await protocol.close();
      }
    },
  });
}
