import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type TLSSocket } from 'node:tls';
import { createPool, runMigrations } from '@print-pantry/db';
import type { PrinterStatus } from '@print-pantry/contracts';
import { generate, parser, type Packet } from 'mqtt-packet';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { hashPassword } from './auth.js';
import { buildServer } from './server.js';

const url = process.env.TEST_DATABASE_URL;
if (!url || new URL(url).pathname !== '/print_pantry_test') throw new Error('Expected isolated print_pantry_test');
const pool = createPool(url);
const printerId = randomUUID();
const requestId = randomUUID();
const name = `x1c-${printerId.slice(0, 8)}`;
const password = 'synthetic test passphrase';
const serial = '00MTEST12345678';
const topic = `device/${serial}/report`;
const root = await mkdtemp(join(tmpdir(), 'pantry-ams-'));
const config = join(root, 'printers.json');
const device = { printerId, host: '127.0.0.1', serial, accessCode: 'testcode', caFile: join(root, 'ca.pem') };
const server = (bambuConfigFile?: string) => buildServer(pool, {
  pool, secureCookie: false, bambuConfigFile,
  indexer: { getStatus: () => ({ running: false, lastScan: null }), rescan: vi.fn() },
});
let operator: string;
let requester: string;
const read = (app: ReturnType<typeof server>, cookie = operator) => app.inject({ url: '/printer-status', headers: { cookie } });

beforeAll(async () => {
  await runMigrations(url);
  await pool.query('INSERT INTO printers (id, name, available) VALUES ($1, $2, false)', [printerId, name]);
  await pool.query(`INSERT INTO users (username,password_hash,role,can_access_source_files)
    VALUES ($1,$3,'operator',true), ($2,$3,'requester',true)`, [name, `${name}-guest`, await hashPassword(password)]);
  const app = server();
  const login = async (username: string) => {
    const response = await app.inject({ method: 'POST', url: '/auth/login', payload: { username, password } });
    return String(response.headers['set-cookie']).split(';')[0];
  };
  try {
    operator = await login(name);
    requester = await login(`${name}-guest`);
  } finally { await app.close(); }
  const openssl = (...args: string[]) => execFileSync('openssl', args, { cwd: root, stdio: 'pipe' });
  openssl('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-days', '1',
    '-subj', '/CN=Local Test CA', '-addext', 'basicConstraints=critical,CA:TRUE', '-keyout', 'ca.key', '-out', 'ca.pem');
  await chmod(device.caFile, 0o644);
  openssl('req', '-new', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes',
    '-subj', `/CN=${serial}`, '-keyout', 'printer.key', '-out', 'printer.csr');
  openssl('x509', '-req', '-in', 'printer.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial',
    '-days', '1', '-out', 'printer.pem');
}, 30_000);

afterAll(async () => {
  try {
    const users = [name, `${name}-guest`];
    await pool.query('DELETE FROM print_requests WHERE id=$1', [requestId]);
    await pool.query('DELETE FROM projects WHERE relative_path=$1', [name]);
    await pool.query('DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE username = ANY($1))', [users]);
    await pool.query('DELETE FROM users WHERE username = ANY($1)', [users]);
    await pool.query('DELETE FROM printers WHERE id=$1', [printerId]);
    await pool.query('DELETE FROM print_swatches WHERE color = ANY($1)', [[name, `${name}-hidden`]]);
  } finally {
    await pool.end();
    await rm(root, { recursive: true, force: true });
  }
});

it('defaults to off and restricts even the disabled endpoint to operators', async () => {
  const app = server();
  try {
    expect((await app.inject('/printer-status')).statusCode).toBe(401);
    expect((await read(app, requester)).statusCode).toBe(403);
    expect((await read(app)).json()).toEqual({ printers: [] });
    expect((await app.inject({ method: 'POST', url: '/printer-status', headers: { cookie: operator } })).statusCode).toBe(404);
  } finally { await app.close(); }
});

it('rejects unsafe, malformed or unmatched configuration without exposing secrets or blocking manual settings', async () => {
  for (const [contents, mode] of [
    ['{"accessCode":"testcode"', 0o600], [JSON.stringify([device]), 0o644],
    [JSON.stringify([{ ...device, host: 'example.test' }]), 0o600],
    [JSON.stringify([{ ...device, serial: '+' }]), 0o600],
    [JSON.stringify([{ ...device, caFile: join(root, 'printer.pem') }]), 0o600],
    [JSON.stringify([{ ...device, printerId: randomUUID() }]), 0o600],
    [JSON.stringify([device, device]), 0o600],
  ] as const) {
    await writeFile(config, contents, { mode });
    await chmod(config, mode);
    const app = server(config);
    try {
      const result = await read(app);
      expect(result.statusCode).toBe(503);
      expect(result.body).not.toContain('testcode');
      expect((await app.inject({ url: '/print-settings', headers: { cookie: operator } })).json().printers)
        .toContainEqual({ id: printerId, name, model: 'other', available: false });
    } finally { await app.close(); }
  }
}, 30_000);

it('verifies TLS identity, subscribes only to reports and starts fresh after a disconnect', async () => {
  const connections: TLSSocket[] = [];
  const packets: Packet[] = [];
  const broker = createServer({ key: await readFile(join(root, 'printer.key')), cert: await readFile(join(root, 'printer.pem')) },
    socket => {
      connections.push(socket);
      const incoming = parser();
      socket.on('data', bytes => incoming.parse(bytes));
      incoming.on('packet', packet => {
        packets.push(packet);
        if (packet.cmd === 'connect') socket.write(generate({
          cmd: 'connack', returnCode: connections.length === 2 ? 3 : 0, sessionPresent: false,
        }));
        if (packet.cmd === 'subscribe') {
          const ack = generate({ cmd: 'suback', messageId: packet.messageId, granted: [0] });
          socket.write(connections.length === 1 ? ack : Buffer.concat([ack, generate({
            cmd: 'publish', qos: 0, dup: false, retain: false, topic,
            payload: JSON.stringify({ print: { command: 'push_status', gcode_state: 'RUNNING' } }),
          })]));
        }
      });
    });
  broker.listen(8883, '127.0.0.1');
  await once(broker, 'listening');
  const report = (print: object, retain = false, target = topic) => connections.at(-1)!.write(generate({
    cmd: 'publish', qos: 0, dup: false, retain, topic: target, payload: JSON.stringify({ print: { command: 'push_status', ...print } }),
  }));
  const app = server(config);
  async function status() {
    const response = await read(app);
    expect(response.headers['cache-control']).toContain('no-store');
    expect(response.body).not.toMatch(/testcode|00MTEST|127\.0\.0\.1|private-file/);
    return response.json<{ printers: PrinterStatus[] }>().printers[0];
  }
  const settings = async () => (await app.inject({ url: '/print-settings', headers: { cookie: operator } })).json();
  try {
    await writeFile(config, JSON.stringify([{ ...device, serial: '00MTEST99999999' }]), { mode: 0o600 });
    const wrong = server(config);
    try {
      const rejected = once(broker, 'tlsClientError');
      await wrong.ready();
      await rejected;
      expect(connections).toHaveLength(0);
      expect((await read(wrong)).json().printers[0].connection).toBe('disconnected');
    } finally { await wrong.close(); }
    await writeFile(config, JSON.stringify([device]), { mode: 0o600 });
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const before = await settings();
    await expect.poll(async () => (await status()).connection, { timeout: 5000 }).toBe('waiting');
    expect((await read(app, requester)).statusCode).toBe(403);
    report({ gcode_state: 'FAILED' }, true);
    report({ gcode_state: 'PAUSE' }, false, 'device/other/report');
    report({ mc_percent: 22, private: 'private-file', ams: { ams_exist_bits: '3', tray_exist_bits: '10' } });
    await expect.poll(async () => (await status()).job).toEqual({ state: null, progressPercent: 22 });
    expect((await status()).slots[4]).toMatchObject({ unit: 2, slot: 1, state: 'loaded' });
    expect((await status()).activeAttempt).toBeNull();
    const printer = { id: printerId, name, available: true };
    await pool.query(`WITH p AS (INSERT INTO projects (name, relative_path) VALUES ($1,$1) RETURNING id)
      INSERT INTO print_requests (id, project_id, project_name, requester_id, status, quantity, printer)
      SELECT $2, p.id, $1, users.id, 'printing', 1, $3 FROM p, users WHERE username=$1`, [name, requestId, printer]);
    const start = async () => (await pool.query<{ id: string }>(
      `INSERT INTO print_attempts (request_id, printer_id, printer, status) VALUES ($1,$2,$3,'printing') RETURNING id`,
      [requestId, printerId, printer],
    )).rows[0].id;
    const first = await start();
    const reference = `PP-${first.replaceAll('-', '')}`;
    expect((await status()).activeAttempt).toEqual({ requestId, reference, matchRemainingMs: null });
    const job = { subtask_name: reference, gcode_state: 'RUNNING', mc_percent: 35, gcode_file: 'private-file.3mf' };
    report(job, true);
    report(job, false, 'device/other/report');
    report({ ...job, subtask_name: 'private-file', mc_percent: 36 });
    await expect.poll(async () => (await status()).job.progressPercent).toBe(36);
    expect((await status()).activeAttempt?.matchRemainingMs).toBeNull();
    report(job);
    await expect.poll(async () => (await status()).activeAttempt?.matchRemainingMs).toBeGreaterThan(0);
    await pool.query("UPDATE print_attempts SET status='failed', reason='fixture', ended_at=now() WHERE id=$1", [first]);
    expect((await status()).activeAttempt).toBeNull();
    const next = await start();
    const retry = `PP-${next.replaceAll('-', '')}`;
    expect((await status()).activeAttempt).toEqual({ requestId, reference: retry, matchRemainingMs: null });
    report({ ...job, subtask_name: retry, gcode_state: 'FINISH', mc_percent: 100 });
    await expect.poll(async () => (await status()).activeAttempt?.matchRemainingMs).toBeGreaterThan(0);
    expect((await pool.query(`SELECT a.status, r.status AS request_status FROM print_attempts a
      JOIN print_requests r ON r.id=a.request_id WHERE a.id=$1`, [next])).rows).toEqual([{ status: 'printing', request_status: 'printing' }]);
    connections[0].destroy();
    await expect.poll(async () => (await status()).connection).toBe('disconnected');
    expect((await status()).job.progressPercent).toBeNull();
    expect((await status()).activeAttempt?.matchRemainingMs).toBeNull();
    vi.advanceTimersByTime(15_000);
    await expect.poll(() => connections[1]?.destroyed, { timeout: 5000 }).toBe(true);
    vi.advanceTimersByTime(15_000);
    await expect.poll(status, { timeout: 5000 }).toMatchObject({
      printerId, connection: 'receiving', slots: [], job: { state: 'RUNNING', progressPercent: null },
      activeAttempt: { reference: retry, matchRemainingMs: null },
    });
    expect(await settings()).toEqual(before);
    const endpoint = `/printers/${printerId}`;
    expect((await app.inject({ method: 'DELETE', url: endpoint, headers: { cookie: operator },
      payload: { expectedRevision: before.revision } })).json().error).toMatch(/monitoring/);
    const green = { unit: 1, slot: 1, material: 'PLA', hex: '#00AA00', color: name, available: true };
    const blue = { ...green, slot: 2, hex: '#0000BB', color: `${name}-hidden`, available: false };
    const save = (swatches: typeof green[], expectedRevision = before.revision, cookie = operator) =>
      app.inject({ method: 'POST', url: `${endpoint}/swatches`, headers: { cookie }, payload: { swatches, expectedRevision } });
    expect((await save([green])).statusCode).toBe(409);
    report({ ams: { ams_exist_bits: '1', tray_exist_bits: '7', ams: [{ id: '0', tray: [
      { id: '0', tray_type: 'PLA', tray_color: '00AA00FF' }, { id: '1', tray_type: 'PLA', tray_color: '0000BBFF' },
      { id: '2' }, { id: '3' },
    ] }] } });
    await expect.poll(async () => (await status()).slots[1]?.color).toBe(blue.hex);
    expect((await save([green], before.revision, requester)).statusCode).toBe(403);
    expect((await save([green, { ...blue, slot: 3 }])).statusCode).toBe(409);
    expect((await save([green, { ...blue, color: name }])).statusCode).toBe(409);
    expect((await save([green, { ...blue, hex: '#123456' }])).statusCode).toBe(409);
    expect(await settings()).toEqual(before);
    const saved = await save([green, blue]);
    expect(saved.statusCode).toBe(200);
    expect(saved.json().revision).toBe(before.revision + 1);
    expect((await save([green])).json().currentRevision).toBe(saved.json().revision);
    expect((await save([{ ...green, color: 'Another name' }], saved.json().revision)).statusCode).toBe(409);
    const visible = (await app.inject({ url: '/print-settings', headers: { cookie: requester } })).json();
    expect(visible.swatches).toContainEqual(expect.objectContaining({ color: name, available: true }));
    expect(visible.swatches).not.toContainEqual(expect.objectContaining({ color: blue.color }));
    expect((await settings()).swatches).toContainEqual(expect.objectContaining({ color: blue.color, available: false }));
    expect(packets.map(p => p.cmd)).toEqual(['connect', 'subscribe', 'connect', 'connect', 'subscribe']);
    for (const packet of packets) {
      if (packet.cmd === 'connect') {
        expect(packet.will).toBeUndefined();
        expect(packet.username).toBe('bblp');
        expect(packet.password?.toString()).toBe(device.accessCode);
      }
      if (packet.cmd === 'subscribe') expect(packet.subscriptions).toEqual([{ topic, qos: 0 }]);
    }
  } finally {
    await app.close();
    vi.useRealTimers();
    for (const socket of connections) socket.destroy();
    broker.close();
  }
}, 30_000);
