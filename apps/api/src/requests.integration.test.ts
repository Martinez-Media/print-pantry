import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, rename, rm, stat, unlink, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createDatabase, createPool, runMigrations } from '@print-pantry/db';
import { createLibraryIndexer } from '@print-pantry/indexer';
import type { PrintSettings } from '@print-pantry/contracts';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { hashPassword, tokenHash } from './auth.js';
import { mcpOperations } from './mcp-operations.js';
import * as storage from './files.js';
import * as publication from './library-publication.js';
import { buildServer } from './server.js';

const url = process.env.TEST_DATABASE_URL;
if (!url || new URL(url).pathname !== '/print_pantry_test') {
  throw new Error('TEST_DATABASE_URL must target an isolated print_pantry_test database');
}

const pool = createPool(url);
const prefix = `requests-${randomUUID()}`;
const password = 'synthetic request test password';
const operatorName = `operator-${randomUUID().slice(0, 12)}`;
const requesterName = `requester-${randomUUID().slice(0, 12)}`;
const otherName = `requester-${randomUUID().slice(0, 12)}`;
const scanIds: string[] = [];
const requestIds: string[] = [];
let root: string;
let server: ReturnType<typeof buildServer>;
let indexer: ReturnType<typeof createLibraryIndexer>;
let projectId: string;
let otherProjectId: string;
let assetId: string;
let secondAssetId: string;
let versionId: string;
let operatorCookie: string;
let requesterCookie: string;
let otherCookie: string;

function mcpFixture(userId: string) {
  const token = 'a'.repeat(64);
  const origin = 'https://pantry.example.test';
  const mcp = buildServer(pool, { pool, root, managedRoot: root, indexer, secureCookie: true,
    mcpKey: { userId, digest: Buffer.from(tokenHash(token), 'hex') } }, origin);
  const headers = { host: new URL(origin).host, authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream' };
  const rpc = (method: string, params?: object, extraHeaders?: Record<string, string>) =>
    mcp.inject({ method: 'POST', url: '/mcp', headers: { ...headers, ...extraHeaders },
      payload: { jsonrpc: '2.0', id: 1, method, params } });
  const call = async (name: string, args: object) => {
    const response = await rpc('tools/call', { name, arguments: args });
    expect(response.statusCode).toBe(200);
    return response.json().result;
  };
  return { mcp, headers, rpc, call, execute: (operation: string, input?: object) => call('execute', { operation, input }) };
}

describe('MCP requests', () => {
  it('discovers operations and submits and approves a real print under the existing queue rules', async () => {
    const { rows: [operator] } = await pool.query<{ id: string }>('SELECT id FROM users WHERE username=$1', [operatorName]);
    const { mcp, headers, rpc, call, execute } = mcpFixture(operator.id);
    try {
      expect((await rpc('tools/list', {}, { authorization: '', cookie: operatorCookie })).statusCode).toBe(401);
      expect((await rpc('tools/list', {}, { origin: 'https://untrusted.example.test' })).statusCode).toBe(403);
      expect((await rpc('tools/list', {}, { host: 'untrusted.example.test' })).statusCode).toBe(403);
      expect((await mcp.inject({ method: 'POST', url: '/requests', headers, payload: {} })).statusCode).toBe(403);
      const initialize = await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
      expect(initialize.json().result.serverInfo.name).toBe('print-pantry');
      expect(initialize.headers).not.toHaveProperty('mcp-session-id');
      expect((await rpc('tools/list')).json().result.tools.map((tool: { name: string }) => tool.name)).toEqual(['discover', 'execute']);
      const discovery = (await call('discover', {})).structuredContent.operations.map((op: { name: string }) => op.name);
      expect(discovery).toEqual(mcpOperations.map(op => op.name));
      const manual = await call('discover', { operation: 'catalog.preview_source' });
      expect(manual.structuredContent.operation.inputSchema.properties.body.required).toEqual(['url']);
      const links = await execute('catalog.sources', { params: { projectId } });
      expect(links.structuredContent.data).toMatchObject({ links: [], preview: null });
      const submitSchema = await call('discover', { operation: 'prints.submit' });
      expect(submitSchema.structuredContent.operation.inputSchema.properties.body.properties.previewId.type).toBe('string');
      const generate = await call('discover', { operation: 'prints.generate' });
      expect(generate.structuredContent.operation.inputSchema.properties.body.required).toEqual(['revision', 'generatorId', 'values']);
      expect((await execute('prints.customizers', { params: { projectId } })).structuredContent.data.generators).toEqual([]);
      expect(submitSchema.structuredContent.operation.inputSchema.properties.body.properties.modelColors.items.required)
        .toEqual(['assetId', 'versionId', 'slot', 'kind']);
      expect(submitSchema.structuredContent.operation.inputSchema.properties.body.required).toContain('projectId');
      const workspace = await execute('workspace.get', { params: { id: projectId } });
      expect(workspace.structuredContent.status).toBe(200);
      const save = await call('discover', { operation: 'workspace.save' });
      expect(save.structuredContent.operation.inputSchema.properties.body.required)
        .toEqual(['expectedRevision', 'folderId', 'reviewId', 'names']);
      const staleSave = await execute('workspace.save', { params: { id: projectId }, body: {
        expectedRevision: workspace.structuredContent.data.revision, folderId: randomUUID(), reviewId: randomUUID(), names: ['README'],
      } });
      expect(staleSave.structuredContent.status).toBe(409);
      const reset = await call('discover', { operation: 'workspace.reset' });
      expect(reset.structuredContent.operation.inputSchema.properties.body).toMatchObject({
        required: ['expectedRevision', 'folderId'], properties: { layout: { enum: ['flat', 'tree'] } },
      });
      const staleCopy = await execute('workspace.copy_files', { params: { id: projectId }, body: {
        expectedRevision: workspace.structuredContent.data.revision, folderId: randomUUID(), sources: [{ assetId, versionId }],
      } });
      expect(staleCopy).toMatchObject({ isError: true, structuredContent: { status: 409 } });
      const denied = await execute('prints.get', { params: { id: 'queue' } });
      expect(denied).toMatchObject({ isError: true, structuredContent: { status: 400 } });
      const search = await execute('catalog.search', { query: { q: 'Desk Lamp' } });
      expect(search.structuredContent.data.items).toEqual(expect.arrayContaining([expect.objectContaining({ id: projectId })]));
      const imported = await execute('imports.check', { body: { url: 'https://www.printables.com/model/1234' } });
      expect(imported.structuredContent.status).toBe(200);
      const submission = await execute('prints.submit', {
        body: { projectId, quantity: 1, selected: [{ assetId, versionId }], submissionKey: randomUUID(),
          modelColors: [{ assetId, versionId, slot: 0, kind: 'custom', hex: '#3c77dd' }] },
      });
      expect(submission.structuredContent.status).toBe(201);
      expect(submission.structuredContent.data.request.selected[0].colors).toMatchObject([{ hex: '#3C77DD', swatch: null }]);
      const id = submission.structuredContent.data.request.id as string;
      requestIds.push(id);
      const before = await execute('prints.queue');
      const expectedRevision = before.structuredContent.data.revision;
      const approval = await execute('prints.transition', { params: { id }, body: { action: 'approve', expectedRevision } });
      expect(approval.structuredContent.data.request).toMatchObject({ id, status: 'queued' });
      expect(discovery).toContain('prints.preparation');
      expect(await execute('prints.preparation', { params: { id } })).toMatchObject({ structuredContent: { status: 409 } });
      const stale = await execute('prints.select_next', { body: { requestId: id, expectedRevision } });
      expect(stale).toMatchObject({ isError: true, structuredContent: { status: 409 } });
      const transition = (await call('discover', { operation: 'prints.transition' })).structuredContent.operation;
      expect(transition.inputSchema.properties.body.properties.action.enum).toContain('cancel');
      const nextRevision = await selectNext(id);
      const cancel = (expectedRevision: number) => execute('prints.transition', {
        params: { id: id.toUpperCase() }, body: { action: 'cancel', expectedRevision },
      });
      expect((await cancel(expectedRevision)).structuredContent.status).toBe(409);
      const canceled = (await cancel(nextRevision)).structuredContent.data.request;
      expect(canceled.status).toBe('canceled');
      expect(canceled.history.at(-1)).toMatchObject({ action: 'cancel', actor: { id: operator.id } });
      expect(await queue()).toMatchObject({ revision: nextRevision + 1, selectedNextId: null, items: [] });
    } finally {
      await mcp.close();
    }
  });

  it('does not grant operator permissions to a requester key or authenticate the REST API', async () => {
    const { rows: [requester] } = await pool.query<{ id: string }>('SELECT id FROM users WHERE username=$1', [requesterName]);
    const { mcp, headers, rpc, execute } = mcpFixture(requester.id);
    try {
      expect(await execute('prints.queue')).toMatchObject({ isError: true, structuredContent: { status: 404 } });
      expect(await execute('prints.preparation')).toMatchObject({ isError: true, structuredContent: { status: 404 } });
      expect(await execute('prints.configure_customizer')).toMatchObject({ isError: true, structuredContent: { status: 404 } });
      expect(await execute('workspace.reset')).toMatchObject({ isError: true, structuredContent: { status: 404 } });
      expect(await execute('workspace.save')).toMatchObject({ isError: true, structuredContent: { status: 404 } });
      expect(await execute('catalog.preview_source')).toMatchObject({ isError: true, structuredContent: { status: 404 } });
      expect((await execute('prints.list')).structuredContent.status).toBe(200);
      expect((await mcp.inject({ url: '/requests', headers })).statusCode).toBe(401);
      expect((await server.inject({ method: 'POST', url: '/mcp', headers, payload: {} })).statusCode).toBe(404);
      await pool.query('UPDATE users SET disabled_at=now() WHERE id=$1', [requester.id]);
      expect((await rpc('tools/list')).statusCode).toBe(401);
    } finally {
      await pool.query('UPDATE users SET disabled_at=NULL WHERE id=$1', [requester.id]);
      await mcp.close();
    }
  });
});

async function scan() {
  await pool.query("UPDATE projects SET storage_kind='legacy' WHERE relative_path LIKE $1", [`${prefix}/%`]);
  await pool.query("UPDATE assets SET storage_kind='legacy' WHERE project_id IN (SELECT id FROM projects WHERE relative_path LIKE $1)", [`${prefix}/%`]);
  const result = await indexer.rescan();
  await pool.query("UPDATE projects SET storage_kind='managed' WHERE relative_path LIKE $1", [`${prefix}/%`]);
  await pool.query("UPDATE assets SET storage_kind='managed' WHERE project_id IN (SELECT id FROM projects WHERE relative_path LIKE $1)", [`${prefix}/%`]);
  scanIds.push(result.id);
  return result;
}

async function login(username: string): Promise<string> {
  const response = await server.inject({ method: 'POST', url: '/auth/login',
    payload: { username, password } });
  expect(response.statusCode).toBe(200);
  return response.headers['set-cookie']!.toString().split(';')[0];
}

async function submit(selected = [{ assetId, versionId }], overrides: Record<string, unknown> = {}) {
  const response = await server.inject({
    method: 'POST', url: '/requests', headers: { cookie: requesterCookie },
    payload: { projectId, selected, quantity: 2, material: 'PLA', color: 'blue', notes: 'For the shelf', ...overrides },
  });
  if (response.statusCode === 201) requestIds.push(response.json().request.id);
  return response;
}

async function queue() {
  const response = await server.inject({ url: '/requests/queue', headers: { cookie: operatorCookie } });
  expect(response.statusCode).toBe(200);
  return response.json();
}

async function action(id: string, name: string, cookie = operatorCookie, extra: Record<string, unknown> = {}) {
  return server.inject({ method: 'PATCH', url: `/requests/${id}`, headers: { cookie },
    payload: { action: name, ...extra } });
}

async function post(url: string, payload: Record<string, unknown>, cookie = operatorCookie) {
  return server.inject({ method: 'POST', url, headers: { cookie }, payload });
}

async function selectNext(requestId: string) {
  const response = await post('/requests/queue/next', { requestId, expectedRevision: (await queue()).revision });
  expect(response.statusCode).toBe(200);
  return response.json().revision as number;
}

beforeAll(async () => {
  await runMigrations(url);
  await runMigrations(url);
  root = await mkdtemp(path.join(process.cwd(), '.pp-requests-'));
  for (const project of ['Desk Lamp', 'Other']) {
    await mkdir(path.join(root, prefix, 'Gadgets', project, 'files'), { recursive: true });
  }
  for (const name of ['part 02.stl', 'part 10.stl']) {
    await writeFile(path.join(root, prefix, 'Gadgets', 'Desk Lamp', 'files', name),
      `solid ${name}\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid ${name}`);
  }
  await writeFile(path.join(root, prefix, 'Gadgets', 'Other', 'files', 'other.stl'), 'solid other\nendsolid other');
  await writeFile(path.join(root, prefix, 'Gadgets', 'Other', 'files', 'block.scad'),
    'width = 20; // [10:5:50]\nsecret_size = 7;\ncube([width, secret_size, 5]);');
  // This fixture shares the legacy scan root with managed storage. Don't reimport private request STLs.
  indexer = createLibraryIndexer({ db: createDatabase(pool), root, ignoredDirectoryNames: ['generated'] });
  expect((await scan()).status).toBe('succeeded');
  const records = await pool.query<{ project_id: string; id: string; current_version_id: string;
    name: string; project_name: string }>(
    `SELECT a.project_id, a.id, a.current_version_id, a.name, p.name AS project_name
     FROM assets a JOIN projects p ON p.id = a.project_id WHERE p.relative_path LIKE $1`,
    [`${prefix}/%`],
  );
  const part = records.rows.find((row) => row.name === 'part 02.stl')!;
  assetId = part.id;
  versionId = part.current_version_id;
  projectId = part.project_id;
  secondAssetId = records.rows.find((row) => row.name === 'part 10.stl')!.id;
  otherProjectId = records.rows.find((row) => row.project_name === 'Other')!.project_id;
  const hash = await hashPassword(password);
  await pool.query(
    `INSERT INTO users (id, username, password_hash, role) VALUES
     ($1,$2,$7,'operator'), ($3,$4,$7,'requester'), ($5,$6,$7,'requester')`,
    [randomUUID(), operatorName, randomUUID(), requesterName, randomUUID(), otherName, hash],
  );
  server = buildServer(pool, { pool, root, managedRoot: root, indexer, secureCookie: false });
  await pool.query('UPDATE users SET can_access_source_files = true WHERE username IN ($1, $2)',
    [requesterName, otherName]);
  operatorCookie = await login(operatorName);
  requesterCookie = await login(requesterName);
  otherCookie = await login(otherName);
});

afterEach(async () => {
  if (!requestIds.length) return;
  await pool.query('UPDATE request_queue_state SET selected_next_id = NULL WHERE id = 1');
  await pool.query('DELETE FROM print_request_history WHERE request_id = ANY($1::uuid[])', [requestIds]);
  await pool.query('DELETE FROM print_request_files WHERE request_id = ANY($1::uuid[])', [requestIds]);
  const deleted = await pool.query<{ submission_id: string | null }>(
    'DELETE FROM print_requests WHERE id = ANY($1::uuid[]) RETURNING submission_id', [requestIds]);
  await pool.query('DELETE FROM import_submissions WHERE id = ANY($1::uuid[]) AND request_id IS NULL',
    [deleted.rows.map(row => row.submission_id).filter(Boolean)]);
  requestIds.length = 0;
});

afterAll(async () => {
  try {
    if (server) await server.close();
    await pool.query('DELETE FROM import_submissions WHERE project_id=$1 AND request_id IS NULL', [projectId]);
    await pool.query('DELETE FROM print_options WHERE project_id=$1', [projectId]);
    await pool.query('DELETE FROM printers WHERE name=$1', [prefix]);
    await pool.query('DELETE FROM print_swatches WHERE color=$1', [prefix]);
    await pool.query(
      'DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE username = ANY($1::text[]))',
      [[operatorName, requesterName, otherName]],
    );
    await pool.query('DELETE FROM users WHERE username = ANY($1::text[])',
      [[operatorName, requesterName, otherName]]);
    const projects = await pool.query<{ id: string }>(
      'SELECT id FROM projects WHERE relative_path LIKE $1', [`${prefix}/%`]);
    const ids = projects.rows.map((row) => row.id);
    if (ids.length) {
      await pool.query('UPDATE assets SET current_version_id = NULL WHERE project_id = ANY($1::bigint[])', [ids]);
      await pool.query('DELETE FROM asset_versions WHERE asset_id IN (SELECT id FROM assets WHERE project_id = ANY($1::bigint[]))', [ids]);
      await pool.query('DELETE FROM assets WHERE project_id = ANY($1::bigint[])', [ids]);
      await pool.query('DELETE FROM projects WHERE id = ANY($1::bigint[])', [ids]);
    }
    const categories = await pool.query<{ id: string }>(
      'SELECT id FROM categories WHERE relative_path = $1 OR relative_path LIKE $2 ORDER BY length(relative_path) DESC',
      [prefix, `${prefix}/%`],
    );
    for (const category of categories.rows) await pool.query('DELETE FROM categories WHERE id = $1', [category.id]);
    if (scanIds.length) {
      await pool.query('DELETE FROM scan_errors WHERE run_id = ANY($1::uuid[])', [scanIds]);
      await pool.query('DELETE FROM scan_runs WHERE id = ANY($1::uuid[])', [scanIds]);
    }
  } finally {
    await pool.end();
    if (root) await rm(root, { recursive: true, force: true });
  }
});

describe('request submission and ownership', () => {
  it('pins only an approved private render, preserving reviewed values and exact bytes after the rule changes', async () => {
    const projectId = otherProjectId;
    const base = `/projects/${projectId}/customizers`;
    const get = (url: string, cookie = operatorCookie) => server.inject({ url, headers: { cookie } });
    const list = (await get(base)).json();
    const id = list.generators[0].id;
    const rule = { revision: list.revision, id, enabled: true, name: 'Block', exposed: ['width'],
      guidance: [{ key: 'width', unit: 'mm', hint: 'Measure the long edge.' }],
      presets: [{ name: 'Wide', values: { width: 40 }, recommended: true }] };
    const save = (revision: string, enabled: boolean, cookie = operatorCookie) => server.inject({ method: 'PUT',
      url: base, headers: { cookie }, payload: { ...rule, revision, enabled } });
    expect((await get(base, requesterCookie)).json().generators).toEqual([]);
    expect((await save(list.revision, true, requesterCookie)).statusCode).toBe(403);
    const { rows: [operator] } = await pool.query<{ id: string }>('SELECT id FROM users WHERE username=$1', [operatorName]);
    const { mcp, call, execute } = mcpFixture(operator.id);
    try {
      const operation = (await call('discover', { operation: 'prints.configure_customizer' })).structuredContent.operation;
      expect(operation.inputSchema.properties.body.properties.guidance.items.required).toContain('key');
      const configure = (body: object) => execute('prints.configure_customizer', { params: { projectId }, body });
      expect((await configure({ ...rule, guidance: [{ key: 'secret_size', unit: 'mm' }] })).structuredContent.status).toBe(400);
      expect((await configure({ ...rule, presets: [...rule.presets, { ...rule.presets[0], name: 'Other' }] })).structuredContent.status).toBe(400);
      expect((await configure(rule)).structuredContent.status).toBe(200);
      const updated = (await execute('prints.customizers', { params: { projectId } })).structuredContent.data;
      expect(updated.sourceRevision).toMatch(/^[a-f0-9]{64}$/);
      expect(updated.sourceRevision).toBe(list.sourceRevision);
      expect(updated.revision).not.toBe(list.revision);
    } finally { await mcp.close(); }
    expect((await save(list.revision, false)).statusCode).toBe(409);
    const active = await get(base, requesterCookie);
    expect(active.json()).not.toHaveProperty('sourceRevision');
    expect(active.json().generators[0]).toMatchObject({ fields: rule.guidance, presets: rule.presets });
    expect(active.body).not.toContain('secret_size');
    const { revision } = active.json();
    const preview = (values: object) => post(`${base}/preview`, { revision, generatorId: id, values }, requesterCookie);
    expect((await preview({ secret_size: 8 })).statusCode).toBe(400);
    expect((await preview({ width: 17 })).statusCode).toBe(400);
    const generated = await preview({ width: 40 });
    expect(generated.statusCode, generated.body).toBe(200);
    const previewId = generated.json().id;
    expect(generated.json().dimensions).toEqual([40, 7, 5]);
    expect((await preview({ width: 40 })).json().id).toBe(previewId);
    const path = `/customizations/${previewId}`;
    expect((await get(`${path}/preview`, otherCookie)).statusCode).toBe(410);
    const original = await get(`${path}/download`, requesterCookie);
    expect(original.statusCode).toBe(200);
    await pool.query('UPDATE users SET can_access_source_files=false WHERE username=$1', [requesterName]);
    try {
      expect((await get(`${path}/download`, requesterCookie)).statusCode).toBe(403);
      expect((await get(`${path}/geometry`, requesterCookie)).statusCode).toBe(403);
      expect((await get(`${path}/preview`, requesterCookie)).json().mask).toMatch(/^iVBOR/);
      const payload = { previewId, projectId, submissionKey: randomUUID(), quantity: 2, detail: 'fine',
        modelColors: [{ assetId: previewId, versionId: previewId, slot: 0, kind: 'custom', hex: '#123abc' }] };
      expect((await post('/requests', payload, otherCookie)).statusCode).toBe(410);
      const before = await queue();
      const put = publication.putVerifiedFile;
      const duringWrite = vi.spyOn(publication, 'putVerifiedFile').mockImplementationOnce(async (...args) => {
        const hash = await put(...args);
        await pool.query('SELECT id FROM request_queue_state WHERE id=1 FOR UPDATE NOWAIT');
        expect((await save(revision, false)).statusCode).toBe(200);
        return hash;
      });
      try {
        const rejected = await post('/requests', payload, requesterCookie);
        expect(rejected.statusCode, rejected.body).toBe(409);
        expect(rejected.json().error).toContain('design or its options changed');
        expect(await queue()).toEqual(before);
        await expect(stat(`${root}/generated/${projectId}/${previewId}/custom.stl`)).rejects.toMatchObject({ code: 'ENOENT' });
      } finally { duringWrite.mockRestore(); }
      expect((await save((await get(base)).json().revision, true)).statusCode).toBe(200);
      const response = await post('/requests', payload, requesterCookie);
      expect(response.statusCode, response.body).toBe(201);
      const request = response.json().request;
      requestIds.push(request.id);
      expect(request).toMatchObject({ selected: [], customization: { name: 'Block', values: { width: 40 } } });
      const retry = await post('/requests', { ...payload, submissionKey: randomUUID(),
        preference: { kind: 'swatch', swatchId: randomUUID(), swatchVersion: 'unavailable' } }, requesterCookie);
      expect(retry.statusCode).toBe(409);
      expect((await save(revision, false)).statusCode).toBe(200);
      expect((await post('/requests', { ...payload, submissionKey: randomUUID() }, requesterCookie)).statusCode).toBe(409);
      expect((await post('/requests', payload, requesterCookie)).json().request.id).toBe(request.id);
      const saved = (await get(`/requests/${request.id}`)).json().request;
      expect(saved.selected[0].colors[0].hex).toBe('#123ABC');
      const download = saved.selected[0].downloadUrl.slice(4);
      expect((await get(download, otherCookie)).statusCode).toBe(404);
      expect((await get(download)).rawPayload).toEqual(original.rawPayload);
      expect((await action(request.id, 'approve')).statusCode).toBe(200);
      expect((await get(`/catalog/projects/${projectId}`)).body).not.toContain(saved.selected[0].assetId);
    } finally {
      await pool.query('UPDATE users SET can_access_source_files=true WHERE username=$1', [requesterName]);
    }
  }, 45_000);

  it('binds each recolor to a selected version and protects retries and source access', async () => {
    const change = { assetId, versionId, slot: 0, kind: 'custom', hex: '#11aa44' };
    const payload = { projectId, selected: [{ assetId, versionId }], modelColors: [change], quantity: 1, submissionKey: randomUUID() };
    for (const modelColors of [[change, change], [{ ...change, slot: 1 }], [{ ...change, hex: 'blue' }]]) {
      expect((await post('/requests', { ...payload, modelColors }, requesterCookie)).statusCode).toBe(400);
    }
    expect((await post('/requests', { ...payload, modelColors: [{ ...change, versionId: randomUUID() }] }, requesterCookie)).statusCode).toBe(409);
    const response = await post('/requests', payload, requesterCookie);
    expect(response.statusCode, response.body).toBe(201);
    const id = response.json().request.id;
    requestIds.push(id);
    expect((await post('/requests', payload, requesterCookie)).statusCode).toBe(200);
    expect((await post('/requests', { ...payload, modelColors: [{ ...change, hex: '#11AA44' }] }, requesterCookie)).statusCode).toBe(200);
    await pool.query(`UPDATE print_requests SET confirmation=jsonb_set(confirmation,'{modelColors}', $2::jsonb) WHERE id=$1`,
      [id, JSON.stringify(payload.modelColors)]);
    expect((await post('/requests', payload, requesterCookie)).statusCode).toBe(200);
    expect((await post('/requests', { ...payload, modelColors: [{ ...change, hex: '#FFFFFF' }] }, requesterCookie)).statusCode).toBe(409);
    const detail = await server.inject({ url: `/requests/${id}`, headers: { cookie: operatorCookie } });
    expect(detail.json().request.selected[0].colors).toEqual([{ label: 'Model', slot: 0, original: '#86A68D', hex: '#11AA44', swatch: null }]);
    await pool.query('UPDATE users SET can_access_source_files=false WHERE username=$1', [requesterName]);
    try {
      expect((await post('/requests', { ...payload, selected: undefined, optionId: randomUUID() }, requesterCookie)).statusCode).toBe(403);
      expect((await server.inject({ url: `/requests/${id}`, headers: { cookie: requesterCookie } })).json().request.selected).toEqual([]);
    } finally { await pool.query('UPDATE users SET can_access_source_files=true WHERE username=$1', [requesterName]); }
  });

  it('prepares an approved pinned model without starting a print and rejects stale reviews', async () => {
    const name = `${prefix} X1C`;
    const created = await post('/printers', { name, available: true, expectedRevision: (await queue()).revision });
    const printer = created.json<PrintSettings>().printers.find(p => p.name === name)!;
    const update = async (name: string, model?: string) => server.inject({ method: 'PUT', url: `/printers/${printer.id}`,
      headers: { cookie: operatorCookie }, payload: { name, model, available: true, expectedRevision: (await queue()).revision } });
    try {
      const request = (await submit([{ assetId, versionId }], { detail: 'ultra' })).json().request;
      const path = `/requests/${request.id}/preparation`;
      const read = (cookie: string) => server.inject({ url: path, headers: { cookie } });
      expect((await read(requesterCookie)).statusCode).toBe(403);
      expect((await read(operatorCookie)).statusCode).toBe(409);
      await action(request.id, 'approve');
      const plan = (await read(operatorCookie)).json();
      expect(plan).toMatchObject({ canExport: true, detail: 'ultra', nozzle: .2, layerHeight: .08 });
      expect(plan.files[0].slots[0]).toMatchObject({ needsColor: true, ams: null });
      const input = { revision: plan.revision, nozzle: .2, layerHeight: .08, confirm: true, colors: ['#125678'] };
      expect((await post(path, { ...input, colors: [] })).statusCode).toBe(400);
      expect((await post(path, input, requesterCookie)).statusCode).toBe(403);
      expect((await post(path, { ...input, layerHeight: .24 })).statusCode).toBe(400);
      expect((await update(prefix)).statusCode).toBe(200);
      expect((await post(path, input)).statusCode).toBe(409);
      const renamed = (await read(operatorCookie)).json();
      expect(renamed).toMatchObject({ printer: { id: printer.id, name: prefix, model: 'x1c' }, canExport: true });
      const output = await post(path, { ...input, revision: renamed.revision });
      expect(output.statusCode, output.statusCode === 200 ? '' : output.body).toBe(200);
      expect(output.rawPayload.subarray(0, 2).toString()).toBe('PK');
      expect((await queue()).items[0].status).toBe('queued');
      expect((await update(name, 'other')).statusCode).toBe(200);
      expect((await read(operatorCookie)).json().canExport).toBe(false);
      await action(request.id, 'assign', operatorCookie, { printerId: null, expectedRevision: (await queue()).revision });
      expect((await post(path, input)).statusCode).toBe(409);
    } finally { await pool.query('DELETE FROM printers WHERE id=$1', [printer.id]); }
  });

  it('replays concurrent direct submissions once per requester without changing history or queue revision', async () => {
    const submissionKey = randomUUID();
    const payload = { projectId, selected: [{ assetId, versionId }], quantity: 2, submissionKey, notes: 'Same part' };
    const before = (await queue()).revision;
    const responses = await Promise.all([post('/requests', payload, requesterCookie),
      post('/requests', { ...payload, submissionKey: submissionKey.toUpperCase() }, requesterCookie)]);
    for (const response of responses) if (response.statusCode === 201) requestIds.push(response.json().request.id);
    expect(responses.map(r => r.statusCode).sort()).toEqual([200, 201]);
    const id = responses[0].json().request.id;
    expect(responses[1].json().request.id).toBe(id);
    const replay = await post('/requests', { ...payload, selected: [{ assetId, versionId, count: 1 }] }, requesterCookie);
    expect(replay.json()).toMatchObject({ request: { id, history: [{ action: 'submit' }] }, revision: before + 1 });
    for (const change of [{ quantity: 3 }, { notes: 'Other' }, { selected: [{ assetId, versionId, count: 2 }] }]) {
      expect((await post('/requests', { ...payload, ...change }, requesterCookie)).statusCode).toBe(409);
    }
    const fulfillment = { projectId, submissionKey, quantity: 2, preference: { kind: 'operator' }, notes: payload.notes };
    expect((await post('/fulfillments', fulfillment, requesterCookie)).statusCode).toBe(409);
    expect((await queue()).revision).toBe(before + 1);
    const other = await post('/requests', payload, otherCookie);
    expect(other.statusCode).toBe(201);
    requestIds.push(other.json().request.id);
    expect(other.json().request.id).not.toBe(id);
    expect((await server.inject({ url: '/fulfillments', headers: { cookie: operatorCookie } })).json().items).toEqual([]);
  });

  it('rejects missing auth, non-operator queue access, bad selections and invalid quantities', async () => {
    expect((await server.inject({ method: 'POST', url: '/requests',
      payload: { projectId, selected: [{ assetId, versionId }], quantity: 1 } })).statusCode).toBe(401);
    expect((await server.inject({ url: '/requests', headers: { cookie: otherCookie } })).json().items).toEqual([]);
    expect((await server.inject({ url: '/requests/queue', headers: { cookie: requesterCookie } })).statusCode).toBe(403);
    expect((await server.inject({ url: '/requests/work', headers: { cookie: requesterCookie } })).statusCode).toBe(403);
    expect((await server.inject({ method: 'PUT', url: '/requests/queue',
      headers: { cookie: requesterCookie }, payload: { orderedIds: [], expectedRevision: 0 } })).statusCode).toBe(403);
    expect((await server.inject({ method: 'POST', url: '/requests/queue/next',
      headers: { cookie: requesterCookie }, payload: { requestId: randomUUID(), expectedRevision: 0 } })).statusCode).toBe(403);
    for (const payload of [
      { selected: [] }, { selected: [{ assetId, versionId }, { assetId, versionId }] },
      { selected: [{ assetId: randomUUID(), versionId }] },
      { selected: [{ assetId, versionId: randomUUID() }] },
      { selected: [{ assetId, versionId }], projectId: otherProjectId },
      { quantity: 0 }, { quantity: 101 }, { quantity: 1.5 },
      { material: ' '.repeat(2) }, { notes: 'x'.repeat(2001) },
    ]) {
      const result = await submit([{ assetId, versionId }], payload);
      expect([400, 410]).toContain(result.statusCode);
    }
    expect((await submit()).statusCode).toBe(201);
    const secondVersion = await pool.query<{ current_version_id: string }>(
      'SELECT current_version_id FROM assets WHERE id = $1', [secondAssetId],
    );
    const multiple = await submit([{ assetId, versionId },
      { assetId: secondAssetId, versionId: secondVersion.rows[0].current_version_id }]);
    expect(multiple.statusCode).toBe(201);
    expect(multiple.json().request.selected).toHaveLength(2);
  });

  it('returns immutable selected metadata and version-aware links, restricted to owner/operator', async () => {
    const response = await submit();
    expect(response.statusCode).toBe(201);
    const { request, revision } = response.json();
    expect(revision).toEqual(expect.any(Number));
    expect(request).toMatchObject({
      projectId, projectName: 'Desk Lamp', status: 'requested', quantity: 2,
      material: 'PLA', color: 'blue', notes: 'For the shelf', queuePosition: null,
      selected: [{ assetId, versionId, name: 'part 02.stl', relativePath: 'files/part 02.stl',
        available: true, unavailableReason: null,
        downloadUrl: `/api/catalog/assets/${assetId}/download?versionId=${versionId}` }],
      history: [{ action: 'submit', fromStatus: null, toStatus: 'requested',
        actor: { username: requesterName } }],
    });
    expect(request.createdAt).toEqual(expect.any(String));
    expect(request.history[0].createdAt).toEqual(expect.any(String));
    expect(JSON.stringify(request)).not.toContain(root);
    expect((await server.inject({ url: `/requests/${request.id}`, headers: { cookie: otherCookie } })).statusCode).toBe(404);
    expect((await server.inject({ url: `/requests/${request.id}`, headers: { cookie: operatorCookie } })).statusCode).toBe(200);
    expect((await server.inject({ url: '/requests', headers: { cookie: requesterCookie } })).json().items)
      .toMatchObject([{ id: request.id, selected: [{ versionId }] }]);
    expect((await server.inject({ url: '/requests', headers: { cookie: otherCookie } })).json().items).toEqual([]);
    expect((await action(request.id, 'cancel', otherCookie)).statusCode).toBe(404);
    expect((await action(request.id, 'approve', requesterCookie)).statusCode).toBe(403);
    expect((await action(request.id, 'cancel', operatorCookie)).statusCode).toBe(403);
  });

  it('serializes transitions, enforces selected-next and audits every status and order change', async () => {
    const first = (await submit()).json().request.id;
    const second = (await submit()).json().request.id;
    const third = (await submit()).json().request.id;
    expect((await action(first, 'approve', operatorCookie, { note: 'Approved' })).json().request.queuePosition).toBe(1);
    expect((await action(second, 'approve')).json().request.queuePosition).toBe(2);
    expect((await action(third, 'decline', operatorCookie, { note: 'Cannot print' })).json().request.status).toBe('declined');
    expect((await action(third, 'approve')).statusCode).toBe(409);
    expect((await action(first, 'start')).statusCode).toBe(409);
    const before = await queue();
    expect(before.items.map((item: { id: string }) => item.id)).toEqual([first, second]);
    expect((await server.inject({ method: 'PUT', url: '/requests/queue', headers: { cookie: operatorCookie },
      payload: { orderedIds: [first], expectedRevision: before.revision } })).statusCode).toBe(409);
    const ordered = await server.inject({ method: 'PUT', url: '/requests/queue', headers: { cookie: operatorCookie },
      payload: { orderedIds: [second, first], expectedRevision: before.revision } });
    expect(ordered.statusCode).toBe(200);
    expect(ordered.json().items.map((item: { id: string; queuePosition: number }) =>
      [item.id, item.queuePosition])).toEqual([[second, 1], [first, 2]]);
    expect((await server.inject({ method: 'PUT', url: '/requests/queue', headers: { cookie: operatorCookie },
      payload: { orderedIds: [second, first], expectedRevision: before.revision } })).json())
      .toMatchObject({ error: expect.stringContaining('refresh'), currentRevision: ordered.json().revision });
    const next = await server.inject({ method: 'POST', url: '/requests/queue/next',
      headers: { cookie: operatorCookie }, payload: { requestId: second, expectedRevision: ordered.json().revision } });
    expect(next.statusCode).toBe(200);
    expect(next.json().selectedNextId).toBe(second);
    expect((await action(first, 'start')).statusCode).toBe(409);
    const started = (await action(second, 'start', operatorCookie, { expectedRevision: next.json().revision,
      note: 'Printing' })).json();
    expect(started.request.status).toBe('printing');
    const decision = { expectedRevision: started.revision, attemptId: started.request.activeAttemptId, note: 'Done' };
    expect((await queue()).selectedNextId).toBeNull();
    expect((await queue()).items[0].queuePosition).toBe(1);
    expect((await action(second, 'complete', operatorCookie, { expectedRevision: started.revision })).statusCode).toBe(400);
    expect((await action(second, 'complete', operatorCookie, decision)).json().request.status).toBe('completed');
    expect((await action(second, 'complete', operatorCookie, decision)).statusCode).toBe(409);
    expect((await action(first, 'cancel', requesterCookie)).json().request.status).toBe('canceled');
    expect((await queue()).items).toEqual([]);
    const detail = (await server.inject({ url: `/requests/${second}`, headers: { cookie: requesterCookie } })).json().request;
    expect(detail.history.map((event: { action: string }) => event.action))
      .toEqual(['submit', 'approve', 'reorder', 'select_next', 'select_next', 'start', 'complete']);
    expect(detail.history.at(-1)).toMatchObject({ actor: { username: operatorName }, note: 'Done' });
    const canceled = (await submit()).json().request.id;
    expect((await action(canceled, 'cancel', requesterCookie)).json().request.status).toBe('canceled');
    expect((await action(canceled, 'approve')).statusCode).toBe(409);
    const selectedCancel = (await submit()).json().request.id;
    expect((await action(selectedCancel, 'approve')).statusCode).toBe(200);
    const selection = await server.inject({ method: 'POST', url: '/requests/queue/next',
      headers: { cookie: operatorCookie },
      payload: { requestId: selectedCancel, expectedRevision: (await queue()).revision } });
    expect(selection.statusCode).toBe(200);
    expect((await action(selectedCancel, 'cancel', requesterCookie)).statusCode).toBe(200);
    expect((await queue()).selectedNextId).toBeNull();
  });

  it('allows only one competing revision-guarded approval and one racing queue mutation', async () => {
    const first = (await submit()).json().request.id;
    const second = (await submit()).json().request.id;
    const revision = (await queue()).revision;
    const approvals = await Promise.all([
      action(first, 'approve', operatorCookie, { expectedRevision: revision }),
      action(second, 'approve', operatorCookie, { expectedRevision: revision }),
    ]);
    expect(approvals.map((item) => item.statusCode).sort()).toEqual([200, 409]);
    const loser = approvals[0].statusCode === 409 ? first : second;
    expect((await action(loser, 'approve')).statusCode).toBe(200);
    const state = await queue();
    expect(state.items.map((item: { queuePosition: number }) => item.queuePosition)).toEqual([1, 2]);
    const selected = await server.inject({ method: 'POST', url: '/requests/queue/next',
      headers: { cookie: operatorCookie },
      payload: { requestId: state.items[0].id, expectedRevision: state.revision } });
    expect(selected.statusCode).toBe(200);
    const raceRevision = selected.json().revision;
    const contenders = await Promise.all([
      action(state.items[0].id, 'start', operatorCookie, { expectedRevision: raceRevision }),
      server.inject({ method: 'PUT', url: '/requests/queue', headers: { cookie: operatorCookie },
        payload: { orderedIds: state.items.map((item: { id: string }) => item.id).reverse(),
          expectedRevision: raceRevision } }),
    ]);
    expect(contenders.map((item) => item.statusCode).sort()).toEqual([200, 409]);
    const after = await queue();
    expect(after.items.map((item: { queuePosition: number }) => item.queuePosition))
      .toEqual(after.items.map((_: unknown, index: number) => index + 1));
    const history = await pool.query<{ action: string }>(
      'SELECT action FROM print_request_history WHERE request_id = $1', [state.items[0].id]);
    expect(history.rows.filter((event) => event.action === 'start')).toHaveLength(contenders[0].statusCode === 200 ? 1 : 0);
    const concurrent = await Promise.all([
      submit(), submit(),
    ]);
    const creations = concurrent.map((item) => item.json().request.id);
    const appended = await Promise.all(creations.map((id) => action(id, 'approve')));
    expect(appended.every((item) => item.statusCode === 200)).toBe(true);
    const positions = (await queue()).items.map((item: { queuePosition: number }) => item.queuePosition);
    expect(positions).toEqual(positions.map((_: number, index: number) => index + 1));
  });

  it('keeps legacy non-printable selections visible for decline, never for starting', async () => {
    const { request } = (await submit()).json();
    await action(request.id, 'approve');
    await selectNext(request.id);
    expect((await action(request.id, 'decline')).statusCode).toBe(409);
    await pool.query("UPDATE assets SET kind='document' WHERE id=$1", [assetId]);
    try {
      expect((await submit()).statusCode).toBe(400);
      await pool.query("UPDATE print_request_files SET file_type='document' WHERE request_id=$1", [request.id]);
      expect((await queue()).items[0].selected[0]).toMatchObject({ available: false, unavailableReason: 'not_printable' });
      const blocked = await action(request.id, 'start');
      expect(blocked.statusCode).toBe(409);
      expect(blocked.json().error).toContain('new request');
      expect((await action(request.id, 'decline')).json().request.status).toBe('declined');
      expect(await queue()).toMatchObject({ selectedNextId: null, items: [] });
    } finally {
      await pool.query("UPDATE assets SET kind='mesh' WHERE id=$1", [assetId]);
    }
  });

  it('blocks approval and start on missing or changed bytes without moving the queue', async () => {
    const id = (await submit()).json().request.id;
    const file = path.join(root, prefix, 'Gadgets', 'Desk Lamp', 'files', 'part 02.stl');
    const stats = await stat(file);
    const before = await queue();
    await rename(file, `${file}.hold`);
    try {
      expect((await action(id, 'approve')).statusCode).toBe(410);
      expect(await queue()).toEqual(before);
    } finally {
      await rename(`${file}.hold`, file);
    }
    expect((await action(id, 'approve')).statusCode).toBe(200);
    const expectedRevision = await selectNext(id);
    await rename(file, `${file}.hold`);
    try {
      expect((await action(id, 'start', operatorCookie, { expectedRevision })).statusCode).toBe(410);
      await writeFile(file, Buffer.alloc(stats.size));
      await utimes(file, stats.atime, stats.mtime);
      const mismatch = await action(id, 'start', operatorCookie, { expectedRevision });
      expect(mismatch.statusCode).toBe(409);
      expect(mismatch.json().code).toBe('file_unavailable');
      expect(mismatch.json().error).toContain('content changed');
      expect(await queue()).toMatchObject({ revision: expectedRevision, selectedNextId: id, items: [{ id }] });
    } finally {
      await rename(`${file}.hold`, file);
    }
    expect((await action(id, 'start', operatorCookie, { expectedRevision })).statusCode).toBe(200);
  });

  it('releases the queue during file verification and rejects a changed catalog snapshot after it', async () => {
    const { request, revision } = (await submit()).json();
    const open = storage.openManagedFile;
    const delayed = vi.spyOn(storage, 'openManagedFile').mockImplementationOnce(async (...args) => {
      const handle = await open(...args);
      try {
        await pool.query('SELECT id FROM request_queue_state WHERE id=1 FOR UPDATE NOWAIT');
        await pool.query('UPDATE assets SET relative_path=relative_path || $2 WHERE id=$1', [assetId, '.moved']);
        return handle;
      } catch (error) {
        await handle.close();
        throw error;
      }
    });
    try {
      const response = await action(request.id, 'approve', operatorCookie, { expectedRevision: revision });
      expect(response.statusCode).toBe(409);
      expect(response.json().error).toContain('Selection changed');
      expect(await queue()).toMatchObject({ revision, items: [] });
    } finally {
      delayed.mockRestore();
      await pool.query("UPDATE assets SET relative_path=regexp_replace(relative_path, '[.]moved$', '') WHERE id=$1", [assetId]);
    }
  });

  it('assigns only the sole available printer on approval and preserves the operator note', async () => {
    const names = [`${prefix}-one`, `${prefix}-two`];
    try {
      const { rows: [printer] } = await pool.query(
        'INSERT INTO printers (name,available) VALUES ($1,false),($2,false) RETURNING id,name', names);
      const approve = async () => {
        const { request } = (await submit()).json();
        const revision = (await queue()).revision;
        const result = await action(request.id, 'approve', operatorCookie, { expectedRevision: revision, note: 'Ready' });
        expect(result.json()).toMatchObject({ revision: revision + 1, request: { status: 'queued', activeAttemptId: null } });
        return result.json().request;
      };
      expect((await approve()).printer).toBeNull();
      await pool.query('UPDATE printers SET available=true WHERE id=$1', [printer.id]);
      const assigned = await approve();
      expect(assigned).toMatchObject({
        printer: { ...printer, available: true },
        history: [{ action: 'submit' }, { action: 'approve', note: 'Ready' }, { action: 'assign', note: printer.name }],
      });
      await pool.query('UPDATE printers SET available=true WHERE name=ANY($1)', [names]);
      expect((await approve()).printer).toBeNull();
      expect((await queue()).items.map((item: { printer: unknown }) => item.printer)).toEqual([null, assigned.printer, null]);
    } finally {
      await pool.query('DELETE FROM printers WHERE name=ANY($1)', [names]);
    }
  });

  it('serializes named printer occupancy, preserves failed attempts and separates history', async () => {
    const config = { name: prefix, available: true, expectedRevision: (await queue()).revision };
    expect((await post('/printers', config, requesterCookie)).statusCode).toBe(403);
    const settings = (await post('/printers', config)).json<PrintSettings>();
    const printerId = settings.printers.find((item) => item.name === prefix)!.id;
    const remove = (expectedRevision: number, cookie = operatorCookie) => server.inject({
      method: 'DELETE', url: `/printers/${printerId}`, headers: { cookie }, payload: { expectedRevision },
    });
    expect((await remove(settings.revision, requesterCookie)).statusCode).toBe(403);
    const [first, second] = [(await submit()).json().request.id, (await submit()).json().request.id];
    await action(first, 'approve');
    await action(second, 'approve');
    const assigned = await action(first, 'assign', operatorCookie, { printerId, expectedRevision: await selectNext(first) });
    expect(assigned.json().request).toMatchObject({ queuePosition: 1, printer: { id: printerId } });
    expect((await remove(assigned.json().revision)).statusCode).toBe(409);
    const race = await Promise.all([1, 2].map(() =>
      action(first, 'start', operatorCookie, { expectedRevision: assigned.json().revision })));
    expect(race.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    const attemptId = race.find(r => r.statusCode === 200)!.json().request.activeAttemptId;
    expect(attemptId).toEqual(expect.any(String));
    const revision = await selectNext(second);
    expect((await action(second, 'start', operatorCookie, { printerId, expectedRevision: revision })).statusCode).toBe(409);
    expect((await action(first, 'fail', operatorCookie, { note: ' ', attemptId, expectedRevision: revision })).statusCode).toBe(400);
    const failed = await action(first, 'fail', operatorCookie, { note: 'Adhesion', attemptId, expectedRevision: revision });
    expect(failed.json().request).toMatchObject({ status: 'failed', attempts: [
      { printer: { name: prefix }, status: 'failed', reason: 'Adhesion', endedAt: expect.any(String) },
    ] });
    const next = await action(second, 'start', operatorCookie, { printerId, expectedRevision: failed.json().revision });
    expect(next.statusCode).toBe(200);
    const retry = await action(first, 'retry', operatorCookie, { expectedRevision: next.json().revision });
    expect(retry.json().request).toMatchObject({ queuePosition: 1, status: 'queued' });
    const unassigned = await action(first, 'assign', operatorCookie, { printerId: null, expectedRevision: retry.json().revision });
    expect(unassigned.json().request.printer).toBeNull();
    const replacement = (await action(first, 'start', operatorCookie, { expectedRevision: await selectNext(first) })).json();
    expect(replacement.request.activeAttemptId).not.toBe(attemptId);
    const work = (await server.inject({ url: '/requests/work', headers: { cookie: operatorCookie } })).json();
    expect(work.settings.revision).toBe(replacement.revision);
    expect(work.requests.filter((r: { id: string }) => r.id === first))
      .toMatchObject([{ status: 'printing', activeAttemptId: replacement.request.activeAttemptId }]);
    for (const name of ['complete', 'fail']) {
      const stale = await action(first, name, operatorCookie, { expectedRevision: replacement.revision, attemptId, note: 'Old' });
      expect(stale.statusCode).toBe(409);
      expect(stale.json().currentRevision).toBe(replacement.revision);
    }
    const done = await action(first, 'complete', operatorCookie, {
      expectedRevision: replacement.revision, attemptId: replacement.request.activeAttemptId,
    });
    expect(done.json().request.activeAttemptId).toBeNull();
    expect(done.json().request.attempts).toMatchObject([
      { status: 'failed', printer: { name: prefix } }, { status: 'completed', printer: null },
    ]);
    const list = async (query: string) => (await server.inject({ url: `/requests?${query}`, headers: { cookie: requesterCookie } })).json();
    expect(await list('scope=active')).toMatchObject({ total: 1, items: [{ id: second }] });
    expect(await list('scope=history&pageSize=1')).toMatchObject({ total: 1, items: [{ id: first }] });
    expect(await list('scope=history&pageSize=1&page=2')).toMatchObject({ total: 1, items: [] });
    const mine = (cookie: string, page = 1) =>
      server.inject({ url: `/requests/mine?page=${page}&pageSize=1`, headers: { cookie } });
    expect((await mine(requesterCookie)).json()).toMatchObject({
      active: [{ id: second }], history: { total: 1, items: [{ id: first }] }, pending: [],
    });
    expect((await mine(requesterCookie, 2)).json()).toMatchObject({ active: [{ id: second }], history: { items: [] } });
    expect((await mine(otherCookie)).json()).toMatchObject({ active: [], history: { total: 0, items: [] }, pending: [] });
    expect((await mine(operatorCookie)).statusCode).toBe(403);
    expect((await remove(done.json().revision)).statusCode).toBe(409);
    const stopped = await action(second, 'fail', operatorCookie, {
      expectedRevision: done.json().revision, attemptId: next.json().request.activeAttemptId, note: 'No filament',
    });
    expect((await remove(done.json().revision)).statusCode).toBe(409);
    const removed = await remove(stopped.json().revision);
    expect(removed.statusCode).toBe(200);
    expect(removed.json<PrintSettings>().printers.map(p => p.id)).not.toContain(printerId);
    const requeued = await action(second, 'retry', operatorCookie, { expectedRevision: removed.json().revision });
    expect(requeued.json().request).toMatchObject({ printer: null, attempts: [{ printer: { name: prefix } }] });
  });

  it('withdraws only the owner’s pending print and prevents later confirmation or retry from reopening it', async () => {
    const payload = { projectId, quantity: 1, preference: { kind: 'operator' }, submissionKey: randomUUID() };
    const { submission } = (await post('/fulfillments', payload, requesterCookie)).json();
    const base = `/fulfillments/${submission.id}`;
    const receipt = (cookie: string) => server.inject({ url: `${base}/receipt`, headers: { cookie } });
    expect((await receipt(otherCookie)).statusCode).toBe(404);
    expect((await receipt(operatorCookie)).json().receipt).toMatchObject({ id: submission.id, projectId, withdrawnAt: null });
    expect((await post(`${base}/withdraw`, {}, otherCookie)).statusCode).toBe(404);
    expect((await post(`${base}/withdraw`, {}, operatorCookie)).statusCode).toBe(404);
    expect((await post(`${base}/withdraw`, {}, requesterCookie)).statusCode).toBe(204);
    expect((await receipt(requesterCookie)).json().receipt.withdrawnAt).toEqual(expect.any(String));
    expect((await post('/fulfillments', payload, requesterCookie)).json().submission.withdrawnAt).toEqual(expect.any(String));
    const mine = await server.inject({ url: '/requests/mine', headers: { cookie: requesterCookie } });
    expect(mine.json()).toMatchObject({ pending: [], closed: [{ id: submission.id }] });
    const pageTwo = await server.inject({ url: '/requests/mine?page=2&pageSize=1', headers: { cookie: requesterCookie } });
    expect(pageTwo.json()).toMatchObject({ history: { total: 1, items: [] }, closed: [] });
    expect((await post(base, { projectId, expectedRevision: (await queue()).revision,
      selected: [{ assetId, versionId, count: 1 }] })).statusCode).toBe(409);
    await pool.query('DELETE FROM import_submissions WHERE id=$1', [submission.id]);
  });

  it('snapshots curated options and fulfills a catalog choice exactly once, even without a URL', async () => {
    const swatch = { material: 'PLA', color: prefix, hex: '#fedcba', available: true };
    const settings = (await post('/swatches', { ...swatch, expectedRevision: (await queue()).revision })).json<PrintSettings>();
    const { id: swatchId, version: swatchVersion } = settings.swatches.find((item) => item.color === prefix)!;
    const preference = { kind: 'swatch', swatchId, swatchVersion };
    const payload = { projectId, quantity: 3, preference, submissionKey: randomUUID(), variantNote: 'Tall' };
    expect((await post('/fulfillments', { ...payload, preference: { kind: 'swatch', swatchId } }, requesterCookie)).statusCode).toBe(409);
    const pending = await post('/fulfillments', payload, requesterCookie);
    expect(pending.statusCode).toBe(201);
    const submission = pending.json().submission;
    expect((await post('/fulfillments', payload, requesterCookie)).json().submission.id).toBe(submission.id);
    expect((await post('/fulfillments', { ...payload, quantity: 4 }, requesterCookie)).statusCode).toBe(409);
    expect((await server.inject({ url: '/fulfillments', headers: { cookie: otherCookie } })).json().items).toEqual([]);
    const selected = [{ assetId, versionId, count: 2 }];
    const options = `/projects/${projectId}/print-options`;
    const created = await post(options, { name: 'Kit', isDefault: true, selected, expectedRevision: settings.revision });
    expect(created.statusCode).toBe(200);
    const { id: optionId, version: optionVersion } = created.json().option;
    const listed = (await server.inject({ url: options, headers: { cookie: requesterCookie } })).json();
    expect(listed.revision).toEqual(created.json().revision);
    expect(listed.items).toMatchObject([{ id: optionId, version: optionVersion, available: true, isDefault: true, selected }]);
    const directInput = { projectId, optionId, optionVersion, quantity: 1, preference, submissionKey: randomUUID(),
      modelColors: [{ ...preference, assetId, versionId, slot: 0 }] };
    expect((await post('/requests', { ...directInput, optionVersion: undefined }, requesterCookie)).statusCode).toBe(409);
    const direct = await post('/requests', directInput, requesterCookie);
    expect(direct.statusCode).toBe(201);
    requestIds.push(direct.json().request.id);
    expect(direct.json().request).toMatchObject({ swatch, optionName: 'Kit', selected });
    const changed = await server.inject({ method: 'PUT', url: `/swatches/${swatchId}`, headers: { cookie: operatorCookie },
      payload: { ...swatch, hex: '#123456', expectedRevision: direct.json().revision } });
    expect(changed.statusCode).toBe(200);
    expect((await post('/requests', directInput, requesterCookie)).json().request.selected[0].colors)
      .toMatchObject([{ hex: '#fedcba', swatch }]);
    expect((await post('/requests', { ...directInput, submissionKey: randomUUID() }, requesterCookie)).statusCode).toBe(409);
    expect((await post('/fulfillments', { ...payload, submissionKey: randomUUID() }, requesterCookie)).statusCode).toBe(409);
    expect((await post('/fulfillments', payload, requesterCookie)).json().submission.print.swatch).toMatchObject(swatch);
    const edit = (expectedRevision: number, name: string) => server.inject({
      method: 'PUT', url: `${options}/${optionId}`, headers: { cookie: operatorCookie },
      payload: { name, isDefault: true, selected, expectedRevision },
    });
    const renamed = await edit(changed.json().revision, 'New kit');
    expect(renamed.statusCode).toBe(200);
    expect((await edit(changed.json().revision, 'Stale edit')).statusCode).toBe(409);
    const currentVersion = renamed.json().option.version;
    expect(currentVersion).not.toEqual(optionVersion);
    expect((await post('/requests', { projectId, optionId, optionVersion, quantity: 1 }, requesterCookie)).statusCode).toBe(409);
    expect((await post('/requests', { ...directInput, optionVersion: currentVersion }, requesterCookie)).statusCode).toBe(409);
    const replay = await post('/requests', directInput, requesterCookie);
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toMatchObject({ request: { id: direct.json().request.id, swatch, optionName: 'Kit' }, revision: renamed.json().revision });
    const confirm = { projectId, selected, optionId, optionVersion: currentVersion, expectedRevision: renamed.json().revision };
    const url = `/fulfillments/${submission.id}`;
    expect((await post(url, confirm, requesterCookie)).statusCode).toBe(403);
    expect((await post(url, { ...confirm, optionVersion })).statusCode).toBe(409);
    expect((await post(url, { ...confirm, selected: [{ assetId, versionId }] })).statusCode).toBe(409);
    const results = await Promise.all([post(url, confirm), post(url, confirm)]);
    expect(results.map((result) => result.statusCode)).toEqual([200, 200]);
    const request = results[0].json().request;
    requestIds.push(request.id);
    expect(results[1].json().request.id).toBe(request.id);
    expect((await post(`${url}/withdraw`, {}, requesterCookie)).statusCode).toBe(409);
    const tracked = await server.inject({ url: `${url}/receipt`, headers: { cookie: requesterCookie } });
    expect(tracked.json().receipt.printRequestId).toBe(request.id);
    expect(request).toMatchObject({ requester: { username: requesterName }, quantity: 3, selected,
      swatch, optionName: 'New kit', preference, variantNote: 'Tall', submissionId: submission.id });
    expect((await queue()).revision).toBe(confirm.expectedRevision + 1);
    expect((await edit(confirm.expectedRevision + 1, 'Third kit')).statusCode).toBe(200);
    expect((await post(url, confirm)).json().request).toMatchObject({ id: request.id, optionName: 'New kit' });
    expect((await post(url, { ...confirm, variantNote: 'Different' })).statusCode).toBe(409);
    expect((await server.inject({ url: '/fulfillments', headers: { cookie: operatorCookie } })).json().items).toEqual([]);
  });

  it('checks URL print choices after replay lookup, including attempts to join an existing import', async () => {
    const swatch = { material: 'PETG', color: prefix, hex: '#abcdef', available: true };
    const settings = (await post('/swatches', { ...swatch, expectedRevision: (await queue()).revision })).json<PrintSettings>();
    const { id, version } = settings.swatches.find(item => item.material === 'PETG' && item.color === prefix)!;
    const payload = { url: `https://example.invalid/${prefix}`, intent: 'print', submissionKey: randomUUID(),
      print: { quantity: 2, preference: { kind: 'swatch', swatchId: id, swatchVersion: version } } };
    const accepted = await post('/imports', payload, requesterCookie);
    expect(accepted.statusCode).toBe(201);
    const importId = accepted.json().request.id;
    try {
      const edited = await server.inject({ method: 'PUT', url: `/swatches/${id}`, headers: { cookie: operatorCookie },
        payload: { ...swatch, hex: '#123456', expectedRevision: settings.revision } });
      expect(edited.statusCode).toBe(200);
      expect((await post('/imports', { ...payload, submissionKey: randomUUID() }, requesterCookie)).statusCode).toBe(409);
      const replay = await post('/imports', payload, requesterCookie);
      expect(replay.statusCode).toBe(200);
      expect(replay.json().request).toMatchObject({ id: importId, submissions: [{ print: { swatch } }] });
    } finally {
      await pool.query('DELETE FROM import_events WHERE request_id=$1', [importId]);
      await pool.query('DELETE FROM import_submissions WHERE request_id=$1', [importId]);
      await pool.query('DELETE FROM import_requests WHERE id=$1', [importId]);
    }
  });

  it('keeps snapshots and history through rename, replacement, missing file and offline scans', async () => {
    const response = await submit([{ assetId, versionId }]);
    expect(response.statusCode).toBe(201);
    const requestId = response.json().request.id;
    const original = path.join(root, prefix, 'Gadgets', 'Desk Lamp', 'files', 'part 02.stl');
    const renamed = path.join(root, prefix, 'Gadgets', 'Desk Lamp', 'files', 'renamed part.stl');
    await rename(original, renamed);
    expect((await scan()).status).toBe('succeeded');
    let detail = (await server.inject({ url: `/requests/${requestId}`, headers: { cookie: requesterCookie } })).json().request;
    expect(detail.selected[0]).toMatchObject({ assetId, versionId, name: 'part 02.stl',
      relativePath: 'files/part 02.stl', available: true });
    await writeFile(renamed, 'solid changed\nendsolid changed');
    expect((await scan()).status).toBe('succeeded');
    detail = (await server.inject({ url: `/requests/${requestId}`, headers: { cookie: requesterCookie } })).json().request;
    expect(detail.selected[0]).toMatchObject({ name: 'part 02.stl', versionId,
      available: false, unavailableReason: 'version_not_current', downloadUrl: null });
    await unlink(renamed);
    expect((await scan()).status).toBe('succeeded');
    detail = (await server.inject({ url: `/requests/${requestId}`, headers: { cookie: requesterCookie } })).json().request;
    expect(detail.selected[0]).toMatchObject({ versionId, available: false,
      unavailableReason: expect.stringMatching(/missing/), downloadUrl: null });
    const secondVersion = await pool.query<{ current_version_id: string }>(
      'SELECT current_version_id FROM assets WHERE id = $1', [secondAssetId],
    );
    const healthyRequest = await submit([{ assetId: secondAssetId,
      versionId: secondVersion.rows[0].current_version_id }]);
    expect(healthyRequest.statusCode).toBe(201);
    const offlineRoot = `${root}-offline`;
    await rename(root, offlineRoot);
    try {
      expect((await scan()).status).toBe('offline');
      await pool.query("UPDATE projects SET storage_kind='legacy' WHERE id=$1", [projectId]);
      expect((await server.inject({ url: `/requests/${requestId}`, headers: { cookie: requesterCookie } })).json().request)
        .toMatchObject({ selected: [{ name: 'part 02.stl', versionId }], history: [{ action: 'submit' }] });
      const offline = (await server.inject({ url: `/requests/${healthyRequest.json().request.id}`,
        headers: { cookie: requesterCookie } })).json().request;
      expect(offline.selected[0]).toMatchObject({
        available: false, unavailableReason: 'migration_required', downloadUrl: null,
      });
      expect((await submit()).statusCode).toBe(409);
    } finally {
      await rename(offlineRoot, root);
    }
  });

  it('allows managed requests and snapshots after an unrelated legacy mount goes offline', async () => {
    const managedProject = (await pool.query<{ id: string }>(
      `INSERT INTO projects (storage_kind, relative_path, name)
       SELECT 'managed', relative_path || '/Explicit managed', 'Explicit managed print project' FROM projects WHERE id = $1 RETURNING id`,
      [projectId],
    )).rows[0].id;
    const managedAsset = randomUUID();
    const managedVersion = randomUUID();
    const managedPath = 'models/docs/exports/images/Blue/part.stl';
    const managedRoot = await mkdtemp(path.join(process.cwd(), '.pp-independent-managed-'));
    const managedServer = buildServer(pool, { pool, root, managedRoot, indexer, secureCookie: false });
    const managedFile = path.join(managedRoot, prefix, 'Gadgets', 'Desk Lamp', 'Explicit managed', managedPath);
    await mkdir(path.dirname(managedFile), { recursive: true });
    const bytes = Buffer.from('solid part');
    await writeFile(managedFile, bytes);
    const mtime = Math.round((await stat(managedFile)).mtimeMs);
    await pool.query(
      `INSERT INTO assets (id, project_id, storage_kind, relative_path, project_relative_path,
        name, kind, extension, size_bytes, mtime_ms)
       SELECT $1,$2,'managed',p.relative_path || '/' || $3,$3,'Managed part','mesh','.stl',10,$4
       FROM projects p WHERE p.id = $2`, [managedAsset, managedProject, managedPath, mtime],
    );
    await pool.query(
      `INSERT INTO asset_versions (id, asset_id, content_hash, size_bytes, mtime_ms) VALUES ($1,$2,$3,10,$4)`,
      [managedVersion, managedAsset, createHash('sha256').update(bytes).digest('hex'), mtime],
    );
    await pool.query('UPDATE assets SET current_version_id = $2 WHERE id = $1', [managedAsset, managedVersion]);
    const offlineRoot = `${root}-managed-offline-test`;
    await rename(root, offlineRoot);
    try {
      expect((await scan()).status).toBe('offline');
      await pool.query("UPDATE projects SET storage_kind='legacy' WHERE id=$1", [projectId]);
      expect((await submit()).statusCode).toBe(409);
      const created = await submit([{ assetId: managedAsset, versionId: managedVersion }], { projectId: managedProject });
      expect(created.statusCode).toBe(201);
      const request = created.json().request;
      expect(request).toMatchObject({
        projectName: 'Explicit managed print project',
        selected: [{ assetId: managedAsset, versionId: managedVersion, variant: 'Blue', available: true,
          unavailableReason: null, downloadUrl: `/api/catalog/assets/${managedAsset}/download?versionId=${managedVersion}` }],
      });
      const detail = await server.inject({ url: `/requests/${request.id}`, headers: { cookie: requesterCookie } });
      expect(detail.json().request.selected[0].available).toBe(true);
      expect((await action(request.id, 'approve')).statusCode).toBe(503);
      expect((await managedServer.inject({ method: 'PATCH', url: `/requests/${request.id}`,
        headers: { cookie: operatorCookie }, payload: { action: 'approve' } })).statusCode).toBe(200);
      const state = await queue();
      expect(state.items.find((item: { id: string }) => item.id === request.id).selected[0].available).toBe(true);
      expect((await submit([{ assetId: managedAsset, versionId: randomUUID() }], { projectId: managedProject })).statusCode)
        .toBe(410);
      await pool.query('UPDATE assets SET storage_kind = $2 WHERE id = $1', [managedAsset, 'legacy']);
      const legacySnapshot = (await server.inject({
        url: `/requests/${request.id}`, headers: { cookie: requesterCookie },
      })).json().request.selected[0];
      expect(legacySnapshot).toMatchObject({ available: false, unavailableReason: 'migration_required' });
      expect((await submit([{ assetId: managedAsset, versionId: managedVersion }], { projectId: managedProject })).statusCode)
        .toBe(409);
    } finally {
      await rename(offlineRoot, root);
      await managedServer.close();
      await rm(managedRoot, { recursive: true, force: true });
    }
  });
});
