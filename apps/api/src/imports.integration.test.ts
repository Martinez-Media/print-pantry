import { randomInt, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDatabase, createPool, runMigrations } from '@print-pantry/db';
import type { ImportRequest, ImportPage } from '@print-pantry/contracts';
import { hashPassword } from './auth.js';
import { buildServer } from './server.js';
import { importSource } from './import-sources.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl || new URL(databaseUrl).pathname !== '/print_pantry_test') {
  throw new Error('TEST_DATABASE_URL must target an isolated print_pantry_test database');
}
const pool = createPool(databaseUrl);
const prefix = `imports-${randomUUID().slice(0, 8)}`;
const users = [0, 1, 2].map((n) => ({ id: randomUUID(), name: `${prefix}-${n}` }));
const modelId = `${Date.now()}${randomInt(1000, 9999)}`;
const modelUrl = `https://makerworld.com/en/models/${modelId}-holder?from=search#profileId-3048005`;
const projectId = `900719925474${randomInt(10000, 99999)}`;
let server: ReturnType<typeof buildServer>;
let root: string;
let cookies: string[];

beforeAll(async () => {
  await runMigrations(databaseUrl);
  root = await mkdtemp(join(tmpdir(), 'pantry-imports-'));
  const hash = await hashPassword('synthetic import test password');
  for (const [index, user] of users.entries()) {
    await pool.query('INSERT INTO users (id, username, password_hash, role) VALUES ($1,$2,$3,$4)',
      [user.id, user.name, hash, index === 0 ? 'operator' : 'requester']);
  }
  server = buildServer(pool, {
    pool, root, secureCookie: false, indexer: {
      getStatus: () => ({ running: false, lastScan: null }),
      rescan: async () => { throw new Error('This fixture does not scan'); },
    },
  });
  cookies = [];
  for (const user of users) {
    const response = await server.inject({
      method: 'POST', url: '/auth/login',
      payload: { username: user.name, password: 'synthetic import test password' },
    });
    expect(response.statusCode).toBe(200);
    cookies.push(response.headers['set-cookie']!.toString().split(';')[0]);
  }
});

afterAll(async () => {
  try {
    if (server) await server.close();
    const ids = users.map((u) => u.id);
    const requests = await pool.query<{ request_id: string }>(
      'SELECT DISTINCT request_id FROM import_submissions WHERE requester_id = ANY($1::uuid[])', [ids],
    );
    const requestIds = requests.rows.map((r) => r.request_id);
    await pool.query('DELETE FROM import_intakes WHERE request_id = ANY($1::uuid[])', [requestIds]);
    await pool.query('DELETE FROM import_events WHERE request_id = ANY($1::uuid[])', [requestIds]);
    await pool.query('DELETE FROM import_submissions WHERE request_id = ANY($1::uuid[])', [requestIds]);
    await pool.query('DELETE FROM import_requests WHERE id = ANY($1::uuid[])', [requestIds]);
    await pool.query('DELETE FROM project_sources WHERE project_id = $1', [projectId]);
    await pool.query('DELETE FROM projects WHERE id = $1', [projectId]);
    await pool.query('DELETE FROM sessions WHERE user_id = ANY($1::uuid[])', [ids]);
    await pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [ids]);
  } finally {
    await pool.end();
    if (root) await rm(root, { recursive: true, force: true });
  }
});

const headers = (user = 1) => ({ cookie: cookies[user] });
const submit = (url: string, user = 1, notes = 'Please add this model', key = randomUUID()) =>
  server.inject({
    method: 'POST', url: '/imports', headers: headers(user),
    payload: { url, title: 'Requested holder', notes, submissionKey: key },
  });
const check = (url: string) => server.inject({
  method: 'POST', url: '/imports/check', headers: headers(), payload: { url },
});

describe('household import intake and operator queue', () => {
  it('starts a file-only submission for the expected operator and replays only the same content', async () => {
    const submissionKey = randomUUID();
    const start = (title: string, user = 0, expected = users[user].id) => server.inject({
      url: '/imports/local', method: 'POST', headers: { ...headers(user), 'x-expected-operator': expected },
      payload: { title, notes: 'First version', submissionKey },
    });
    expect((await start('Tray', 1)).statusCode).toBe(403);
    expect((await start('Tray', 0, users[1].id)).statusCode).toBe(403);
    expect((await start('   ')).statusCode).toBe(400);
    const created = await start('Tray');
    expect(created.statusCode).toBe(201);
    const { request, submissionId } = created.json();
    expect(request).toMatchObject({
      status: 'awaiting_files', revision: 1,
      source: { provider: 'local', url: '', canonicalUrl: '', key: expect.stringMatching(/^local:[a-f0-9-]{36}$/) },
      submissions: [{ id: submissionId, sourceUrl: '', notes: 'First version', print: null }],
    });
    const replay = await start('Tray');
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toMatchObject({ submissionId, request: { id: request.id, source: request.source } });
    expect((await start('Another tray')).statusCode).toBe(409);
    expect((await submit(modelUrl, 0, 'First version', submissionKey)).statusCode).toBe(409);
  });

  it('starts a private file review only for a fresh link and the same signed-in operator', async () => {
    const url = `https://example.invalid/${prefix}/new`;
    const start = (submissionKey: string, user = 0, expected = users[user].id) => server.inject({
      url: '/imports', method: 'POST', headers: { ...headers(user), 'x-expected-operator': expected },
      payload: { url, intent: 'save', startReview: true, submissionKey },
    });
    const key = randomUUID();
    expect((await start(key, 1)).statusCode).toBe(403);
    expect((await start(key, 0, users[1].id)).statusCode).toBe(403);
    const created = await start(key);
    expect(created.statusCode).toBe(201);
    expect(created.json().request).toMatchObject({ status: 'awaiting_files', revision: 1, projectId: null });
    expect((await start(key)).json().request.id).toBe(created.json().request.id);
    expect((await start(randomUUID())).statusCode).toBe(409);
    expect((await start(key)).json().request.submissions).toHaveLength(1);
  });

  it('authenticates all surfaces and validates URLs without fetching them', async () => {
    for (const url of ['/imports', '/imports/check']) {
      const response = await server.inject({ method: url.endsWith('check') ? 'POST' : 'GET', url,
        ...(url.endsWith('check') ? { payload: { url: modelUrl } } : {}) });
      expect(response.statusCode).toBe(401);
    }
    for (const url of ['file:///tmp/private', 'https://name:secret@example.invalid/', 'invalid']) {
      expect((await check(url)).statusCode).toBe(400);
      expect((await submit(url)).statusCode).toBe(400);
    }
  });

  it('persists any-site URL/title/notes and makes retries idempotent', async () => {
    const url = `https://example.invalid/${prefix}/model?id=42#variant`;
    const key = randomUUID();
    const response = await submit(url, 1, 'Keep this exact variant', key);
    expect(response.statusCode).toBe(201);
    const item = response.json<{ request: ImportRequest }>().request;
    expect(item).toMatchObject({
      status: 'submitted', revision: 0, source: { url, provider: 'other', modelId: null },
      submissions: [{ notes: 'Keep this exact variant', requester: { id: users[1].id } }],
    });
    const retry = await submit(url, 1, 'Keep this exact variant', key);
    expect(retry.statusCode).toBe(200);
    expect(retry.json().request.id).toBe(item.id);
    expect(retry.json().request.submissions).toHaveLength(1);
    expect((await submit(url, 1, 'Different content', key)).statusCode).toBe(409);
    const found = await server.inject({ url: `/imports/${item.id}`, headers: headers() });
    expect(found.json().request.submissions[0].notes).toBe('Keep this exact variant');
    expect((await server.inject({ url: `/imports/${item.id}`, headers: headers(2) })).statusCode).toBe(404);
    const own = await server.inject({ url: '/imports', headers: headers(2) });
    expect(own.json<ImportPage>().items.map((r) => r.id)).not.toContain(item.id);
  });

  it('joins matching MakerWorld models while preserving private notes and each profile URL', async () => {
    const first = await submit(modelUrl, 1, 'Private requester one notes');
    expect(first.statusCode).toBe(201);
    const id = first.json().request.id;
    const match = await check(`https://www.makerworld.com/de/models/${modelId}-renamed#profileId-17`);
    expect(match.json()).toMatchObject({
      source: { modelId, profileId: '17' }, pending: { id, status: 'submitted' },
    });
    expect(JSON.stringify(match.json())).not.toContain('Private requester');
    const secondUrl = `https://makerworld.com/en/models/${modelId}-different#profileId-19`;
    const second = await server.inject({
      method: 'POST', url: '/imports', headers: headers(2), payload: {
        url: secondUrl, submissionKey: randomUUID(), intent: 'print', notes: 'Private requester two notes',
        print: { quantity: 3, preference: { kind: 'special', description: 'Pale blue' } },
      },
    });
    expect(second.json()).toMatchObject({ joined: true, request: { id } });
    expect(second.json().request.submissions).toHaveLength(1);
    expect(second.json().request.submissions[0].sourceUrl).toBe(secondUrl);
    expect(JSON.stringify(second.json())).not.toContain('Private requester one notes');
    expect(JSON.stringify(second.json())).not.toContain('3048005');
    const own = await server.inject({ url: `/imports/${id}`, headers: headers() });
    expect(JSON.stringify(own.json())).not.toContain('Pale blue');
    expect(own.json().request).not.toHaveProperty('membershipVersion');
    expect(own.json().request.submissions).toMatchObject([{ intent: 'save', profileId: '3048005', print: null }]);
    const admin = await server.inject({ url: `/imports/${id}`, headers: headers(0) });
    expect(admin.json().request.submissions).toHaveLength(2);
    expect(admin.json().request.submissions.map((s: { notes: string }) => s.notes).sort())
      .toEqual(['Private requester one notes', 'Private requester two notes']);
  });

  it('serializes simultaneous submissions and repeated network retries', async () => {
    const url = `https://example.invalid/${prefix}/concurrent`;
    const keys = [randomUUID(), randomUUID(), randomUUID()];
    const responses = await Promise.all(keys.flatMap((key) => [
      submit(url, 1, 'Concurrent notes', key), submit(url, 1, 'Concurrent notes', key),
    ]));
    expect(responses.every((r) => [200, 201].includes(r.statusCode))).toBe(true);
    expect(new Set(responses.map((r) => r.json().request.id)).size).toBe(1);
    const id = responses[0].json().request.id;
    const admin = await server.inject({ url: `/imports/${id}`, headers: headers(0) });
    expect(admin.json().request.submissions).toHaveLength(3);
  });

  it('enforces operator transitions, revision checks, reasons, and retained history', async () => {
    const url = `https://example.invalid/${prefix}/transitions`;
    const item = (await submit(url)).json<{ request: ImportRequest }>().request;
    const act = (action: string, expectedRevision: number, note?: string, user = 0, expectedMembershipVersion?: string) =>
      server.inject({ method: 'PATCH', url: `/imports/${item.id}`, headers: headers(user),
        payload: { action, expectedRevision, expectedMembershipVersion, note } });
    expect((await act('accept', 0, undefined, 1)).statusCode).toBe(403);
    const accepted = await act('accept', 0, 'I will acquire the files');
    expect(accepted.statusCode).toBe(200);
    expect(accepted.json().request).toMatchObject({ status: 'awaiting_files', revision: 1 });
    expect((await act('accept', 0)).statusCode).toBe(409);
    const version = accepted.json().request.membershipVersion;
    expect((await act('decline', 1, '   ', 0, version)).statusCode).toBe(400);
    expect((await act('decline', 1, 'No review')).statusCode).toBe(400);
    const declined = await act('decline', 1, 'License does not permit this use', 0, version);
    expect(declined.json().request.status).toBe('declined');
    expect(declined.json().request.history).toHaveLength(3);
    expect((await act('cancel', 2, 'Too late', 0, version)).statusCode).toBe(409);
    const replacement = await submit(url, 2);
    expect(replacement.json().request.id).not.toBe(item.id);
  });

  it.each(['decline', 'cancel'])('rejects stale %s after a join without invalidating the prepared plan', async action => {
    const url = `https://example.invalid/${prefix}/shared-${action}`;
    const id = (await submit(url)).json().request.id;
    const plan = { schemaVersion: 1, metadata: { name: 'Prepared holder' }, files: [], warnings: [], duplicates: [] };
    await pool.query('INSERT INTO import_intakes (request_id, plan) VALUES ($1,$2)', [id, plan]);
    await pool.query("UPDATE import_requests SET status = 'ready_for_review', revision = 8 WHERE id = $1", [id]);
    const read = async () => (await server.inject({ url: `/imports/${id}`, headers: headers(0) }))
      .json<{ request: ImportRequest }>().request;
    const decide = (expectedMembershipVersion?: string) =>
      server.inject({ method: 'PATCH', url: `/imports/${id}`, headers: headers(0),
        payload: { action, expectedRevision: 8, expectedMembershipVersion, note: 'License prevents sharing' } });
    const reviewed = await read();
    expect(reviewed.membershipVersion).toBeTruthy();
    const key = randomUUID();
    const join = () => submit(url, 2, 'Please include me', key);
    expect((await join()).json()).toMatchObject({ joined: true, request: { id, revision: 8 } });
    expect((await decide(reviewed.membershipVersion)).statusCode).toBe(409);
    const current = await read();
    expect(current).toMatchObject({ status: 'ready_for_review', revision: 8, history: reviewed.history });
    expect(current.submissions).toHaveLength(2);
    expect(current.membershipVersion).not.toBe(reviewed.membershipVersion);
    expect((await pool.query('SELECT plan FROM import_intakes WHERE request_id = $1', [id])).rows[0].plan).toEqual(plan);
    expect((await join()).statusCode).toBe(200);
    expect((await decide(current.membershipVersion)).json().request).toMatchObject({
      status: action === 'cancel' ? 'canceled' : 'declined', revision: 9,
    });
  });

  it('finds legacy scalar and structured sources, preserving bigint IDs above JS precision', async () => {
    const url = `https://makerworld.com/fr/models/${modelId}7-legacy?from=search`;
    await pool.query(
      'INSERT INTO projects (id, relative_path, name, source_url) VALUES ($1,$2,$3,$4)',
      [projectId, `${prefix}/legacy`, 'Legacy holder', url],
    );
    const match = await check(`https://makerworld.com/en/models/${modelId}7-renamed#profileId-12`);
    expect(match.json().projects).toEqual([{ id: projectId, name: 'Legacy holder', available: false, storageKind: 'legacy' }]);
    const detail = await server.inject({ url: `/catalog/projects/${projectId}`, headers: headers() });
    expect(detail.statusCode).toBe(404);
    expect((await server.inject({ url: '/catalog/projects/9223372036854775808', headers: headers() })).statusCode).toBe(404);
    expect((await server.inject({ method: 'PATCH', url: '/catalog/projects/9223372036854775808',
      headers: headers(0), payload: { notes: 'Overflow' } })).statusCode).toBe(400);
    const structuredUrl = `https://example.invalid/${prefix}/structured-source`;
    await pool.query(
      `INSERT INTO project_sources (project_id, source_key, source_url, canonical_url, provider, evidence)
       VALUES ($1,$2,$3,$3,'other','test fixture')`,
      [projectId, importSource(structuredUrl).key, structuredUrl],
    );
    expect((await check(structuredUrl)).json().projects[0].id).toBe(projectId);
    expect(typeof (await pool.query('SELECT id FROM projects WHERE id = $1', [projectId])).rows[0].id).toBe('string');
    const typed = await createDatabase(pool).query.projects.findFirst({
      where: (project, { eq }) => eq(project.id, projectId),
    });
    expect(typed?.id).toBe(projectId);
  });

  it('paginates the queue and rejects invalid page and action input', async () => {
    const result = await server.inject({ url: '/imports?page=1&pageSize=1', headers: headers(0) });
    expect(result.statusCode).toBe(200);
    expect(result.json<ImportPage>().items).toHaveLength(1);
    expect(result.json().total).toBeGreaterThan(1);
    const empty = await server.inject({ url: '/imports?page=1000000&pageSize=1', headers: headers(0) });
    expect(empty.json()).toMatchObject({ items: [], total: result.json().total });
    expect((await server.inject({ url: '/imports?pageSize=51', headers: headers() })).statusCode).toBe(400);
    expect((await server.inject({ url: '/imports/not-an-id', headers: headers() })).statusCode).toBe(400);
  });

  it('batches a full page and limits related rows per import after requester filtering', async () => {
    const urls = Array.from({ length: 12 }, (_, i) => `https://example.invalid/${prefix}/batch-${i}`);
    const ids: string[] = [];
    for (const url of urls.slice(0, -1)) ids.push((await submit(url)).json().request.id);
    const key = randomUUID();
    const original = () => server.inject({
      method: 'POST', url: '/imports', headers: headers(), payload: {
        url: urls.at(-1), submissionKey: key, intent: 'print', print: { quantity: 2, preference: { kind: 'operator' } },
      },
    });
    const created = (await original()).json();
    ids.push(created.request.id);
    const id = ids.at(-1)!;
    await pool.query(
      `INSERT INTO import_submissions (request_id, requester_id, submission_key, source_url, notes, created_at)
       SELECT $1, $2, gen_random_uuid(), $3, 'Private ' || n, now() + n * interval '1 hour'
       FROM generate_series(1, 101) n`, [id, users[2].id, urls.at(-1)],
    );
    await pool.query(
      `INSERT INTO import_events (request_id, actor_id, status, note, created_at)
       SELECT $1, $2, 'submitted', 'Operator ' || n, now() + n * interval '1 second'
       FROM generate_series(1, 101) n`, [id, users[0].id],
    );
    const page = async (user: number) => (await server.inject({
      url: '/imports?pageSize=12', headers: headers(user),
    })).json<ImportPage>().items;
    const queries = vi.spyOn(Client.prototype, 'query');
    let admin: ImportRequest[];
    try {
      admin = await page(0);
      const reads = queries.mock.calls.filter(([sql]) => /\bFROM import_/i.test(String(sql)));
      expect(reads.length).toBeGreaterThan(0);
      expect(reads.length).toBeLessThanOrEqual(4);
    } finally {
      queries.mockRestore();
    }
    expect(admin.map(item => item.id)).toEqual([...ids].reverse());
    expect(admin[0].submissions).toHaveLength(100);
    expect(admin[0].pendingPrintCount).toBe(1);
    expect((await page(2))[0].pendingPrintCount).toBe(0);
    expect(admin[0].membershipVersion).toBeUndefined();
    const more = (user: number) => server.inject({
      url: `/imports/${id}?submissions=${encodeURIComponent(admin[0].nextSubmissions!)}`, headers: headers(user),
    });
    expect((await more(1)).statusCode).toBe(403);
    const last = (await more(0)).json<{ request: ImportRequest }>().request;
    expect(last.submissions).toHaveLength(2);
    expect(last.submissions.at(-1)?.requester.id).toBe(users[1].id);
    expect(last.submissions.at(-1)?.id).toBe(created.submissionId);
    expect((await original()).json().submissionId).toBe(created.submissionId);
    expect(last.membershipVersion).toBeTruthy();
    expect(last.nextSubmissions).toBeUndefined();
    const decline = (version?: string) => server.inject({ method: 'PATCH', url: `/imports/${id}`, headers: headers(0),
      payload: { action: 'decline', expectedRevision: admin[0].revision, expectedMembershipVersion: version, note: 'Cannot print' } });
    expect((await decline(admin[0].membershipVersion)).statusCode).toBe(400);
    expect(admin[0].submissions[0].notes).toBe('Private 101');
    expect(admin[0].history).toHaveLength(100);
    expect(admin[0].history.at(-1)?.note).toBe('Operator 2');
    expect(admin[1].submissions).toHaveLength(1);
    expect(admin[1].history).toHaveLength(1);
    const own = await page(1);
    expect(own[0]).not.toHaveProperty('membershipVersion');
    expect(own[0].submissions).toMatchObject([{ requester: { id: users[1].id } }]);
    expect(own[0].history).toHaveLength(100);
    expect(own[0].history.every(event => event.note === null)).toBe(true);
    expect(JSON.stringify(own)).not.toContain('Private ');
    const joined = await submit(urls.at(-1)!, 2, 'Additional submission');
    expect(joined.json().joined).toBe(true);
    const updated = (await page(0))[0];
    expect(updated.submissions).toEqual(admin[0].submissions);
    expect(updated.nextSubmissions).not.toBe(admin[0].nextSubmissions);
    expect((await more(0)).statusCode).toBe(409);
    expect((await decline(last.membershipVersion)).statusCode).toBe(409);
    const withdraw = (user: number) => server.inject({ method: 'POST', url: `/fulfillments/${created.submissionId}/withdraw`,
      headers: headers(user), payload: {} });
    expect((await withdraw(2)).statusCode).toBe(404);
    expect((await withdraw(1)).statusCode).toBe(204);
    expect((await page(2))[0].status).toBe('submitted');
    const stale = await server.inject({ url: `/imports/${id}?submissions=${encodeURIComponent(updated.nextSubmissions!)}`, headers: headers(0) });
    expect(stale.statusCode).toBe(409);
    expect((await page(0))[0].pendingPrintCount).toBe(0);
    expect((await page(1))[0].submissions[0].withdrawnAt).toBeTruthy();
  });
});
