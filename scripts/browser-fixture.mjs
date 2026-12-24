// Run against a new database and disposable stores; never reuse an application's DATABASE_URL.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import process from 'node:process';
import { URL } from 'node:url';
import console from 'node:console';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { createPool, runMigrations } from '@print-pantry/db';
import { hashPassword } from '../apps/api/dist/auth.js';
import { runLibraryCli } from '../apps/api/dist/library-cli.js';

const adminUrl = new URL(process.env.PANTRY_E2E_ADMIN_URL);
assert.equal(adminUrl.pathname, '/postgres', 'Use the postgres maintenance DB on a dedicated PostgreSQL instance');
assert.equal(adminUrl.search, '', 'Use an explicit admin connection without query overrides');
const dbName = `print_pantry_e2e_${randomBytes(8).toString('hex')}`;
const admin = createPool(adminUrl.href);
const url = new URL(adminUrl);
url.pathname = `/${dbName}`;
const root = await mkdtemp(join(tmpdir(), 'print-pantry-e2e-'));
const managed = join(root, 'managed');
const legacy = join(root, 'legacy');
const password = randomUUID();
const webPort = Number(process.env.PANTRY_E2E_WEB_PORT ?? 5173);
const apiPort = Number(process.env.PANTRY_E2E_API_PORT ?? 3000);
const baseURL = `http://127.0.0.1:${webPort}`;
const apiURL = `http://127.0.0.1:${apiPort}`;
const env = { ...process.env, DATABASE_URL: url.href, NODE_ENV: 'development',
  LEGACY_LIBRARY_ROOT: legacy, IMPORT_STORAGE_ROOT: join(root, 'intake'), MANAGED_LIBRARY_ROOT: managed,
  MANAGED_CLIENT_MOUNT_PREFIX: '/synthetic-managed', AI_SETTINGS_KEY_FILE: join(root, 'ai.key'),
  PROJECT_WORKSPACE_ROOT: join(root, 'working'), PROJECT_WORKSPACE_CLIENT_MOUNT_PREFIX: '/Volumes/Synthetic Work',
  COOKIE_SECURE: 'false', DISPLAY_LANGUAGE: 'en', API_PORT: String(apiPort), WEB_PORT: String(webPort),
  PANTRY_E2E_BASE_URL: baseURL, PANTRY_E2E_SYNTHETIC: '1', PANTRY_E2E_PASSWORD: password,
  PANTRY_E2E_SYNTHETIC_LIBRARY_ROOT: managed };
const children = [];
// Exercise the real provider adapter without sending test inventories off-host.
const provider = createServer(async (request, response) => {
  response.setHeader('Content-Type', 'application/json');
  if (request.url === '/v1/models' && request.method === 'GET') {
    return response.end(JSON.stringify({ object: 'list', data: [{ id: 'fixture-model', object: 'model' }] }));
  }
  if (request.url !== '/v1/responses' || request.method !== 'POST') {
    response.writeHead(404).end();
    return;
  }
  let body = '';
  for await (const chunk of request) body += chunk;
  const { input } = JSON.parse(body);
  const { projects, comparisons } = JSON.parse(input[0].content[0].text);
  const text = comparisons ? JSON.stringify({ findings: projects.flatMap(({ key, files }) => {
    const file = files.find(f => f.name === 'Cable Giude.stl');
    if (!file) return [];
    const evidence = files.map(f => f.key);
    return [
      { project: key, file: null, action: 'title', suggestion: 'Desk Cable Guide', reason: 'Both models identify the desk guide.', evidence },
      { project: key, file: file.key, action: 'file', suggestion: 'Cable Guide.stl', reason: 'Correct spelling matches the STEP file and title.', evidence },
    ];
  }) }) : JSON.stringify({ projects: projects.map(({ key, name, category, files }) => ({
    key, name: name.replace('(+Video', '(+ Video'), category, englishTitle: 'Cable Holder M3 (+ Video)',
    paths: files.map(({ id, path, locked }) => ({ id, path: locked ? path : path.replace(' final-FINAL', '') })),
  })) });
  response.end(JSON.stringify({ object: 'response', status: 'completed',
    output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }] }));
});
const stop = new globalThis.AbortController();
process.once('SIGINT', () => stop.abort());
process.once('SIGTERM', () => stop.abort());
function start(args, cwd) {
  stop.signal.throwIfAborted();
  const child = spawn(process.execPath, args, { cwd, env, stdio: 'inherit' });
  children.push(child);
  return child;
}
async function ready(child, endpoint) {
  for (let i = 0; i < 100; i++) {
    assert.equal(child.exitCode, null, `Server exited before ${endpoint} became ready`);
    try {
      if ((await globalThis.fetch(endpoint, { signal: globalThis.AbortSignal.timeout(1000) })).ok) {
        await delay(100);
        assert.equal(child.exitCode, null);
        return;
      }
    } catch (error) { if (!(error instanceof TypeError)) throw error; }
    await delay(100);
  }
  throw new Error(`Server did not become ready: ${endpoint}`);
}
async function library(...args) {
  stop.signal.throwIfAborted();
  let json;
  const code = await runLibraryCli([...args, '--url', apiURL, '--username', 'syntheticoperator',
    '--password-stdin', '--wait', '--json'], { password: async () => password, out: value => { json = JSON.parse(value); } });
  assert.equal(code, 0, `Adoption stage failed: ${args[0]}`);
  return json;
}
let created = false;
try {
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  env.OPENAI_BASE_URL = `http://127.0.0.1:${provider.address().port}/v1`;
  await admin.query(`CREATE DATABASE ${dbName} TEMPLATE template0`);
  created = true;
  await runMigrations(url.href);
  const interruptedScan = randomUUID();
  const db = createPool(url.href);
  try {
    const hash = await hashPassword(password);
    for (const [name, role] of [['operator', 'operator'], ['requester', 'requester'], ['guest', 'requester']]) {
      await db.query('INSERT INTO users (username,password_hash,role) VALUES ($1,$2,$3)', [`synthetic${name}`, hash, role]);
    }
    const trusted = await db.query("SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='users' AND column_name='can_access_source_files'");
    if (trusted.rowCount) await db.query("UPDATE users SET can_access_source_files=true WHERE username='syntheticrequester'");
    // Simulate a prior process exiting after persisting a scan but before completing it.
    await db.query("INSERT INTO scan_runs (id, status) VALUES ($1, 'running')", [interruptedScan]);
  } finally { await db.end(); }
  const projects = [
    ['Desk Tray', ['part 01.stl', 'part 02.stl']], ['Cable Clip', ['clip.stl']],
    ['Cable Guide', ['Cable Giude.stl', 'Desk Cable Guide.step', 'Desk Cable Guide.stl']],
    ...Array.from({ length: 13 }, (_, index) => [`Boundary ${String(index + 1).padStart(2, '0')}`, ['sample.stl']]),
  ];
  for (const [name, files] of projects) {
    const dir = join(legacy, 'Household', name);
    await mkdir(dir, { recursive: true });
    for (const file of files) {
      const solid = file === 'part 01.stl' ? 'tray one' : file === 'part 02.stl' ? 'tray two' : name;
      await writeFile(join(dir, file), `solid ${solid}\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 10 0 0\nvertex 0 10 0\nendloop\nendfacet\nendsolid ${solid}\n`);
    }
  }
  await mkdir(managed);
  await mkdir(env.PROJECT_WORKSPACE_ROOT);
  await mkdir(env.IMPORT_STORAGE_ROOT);
  await ready(start(['apps/api/dist/index.js']), `${apiURL}/ready`);
  const recovery = createPool(url.href);
  try {
    const { rows } = await recovery.query(`SELECT r.id, r.status, r.finished_at IS NOT NULL AS finished, e.code
      FROM scan_runs r LEFT JOIN scan_errors e ON e.run_id = r.id`);
    assert.deepEqual(rows, [{ id: interruptedScan, status: 'failed', finished: true, code: 'SCAN_INTERRUPTED' }]);
  } finally { await recovery.end(); }
  await library('index');
  const plan = await library('plan');
  assert.equal(plan.total, projects.length);
  await library('copy', plan.id, '--fingerprint', plan.fingerprint, '--confirm-retained-copies', '--acknowledge-warnings');
  const activated = await library('activate', plan.id, '--fingerprint', plan.fingerprint, '--confirm-activation');
  assert.equal(activated.counts.activated, projects.length);
  const trial = join(legacy, 'Filing', 'Kabelhalter M3 (+Video)');
  await mkdir(trial, { recursive: true });
  await writeFile(join(trial, 'Desk+Cable+Clip.stl'), 'synthetic cable clip');
  await writeFile(join(trial, 'Bracket final-FINAL.step'), 'synthetic bracket');
  await writeFile(join(trial, 'Cover final-FINAL.stl'), 'synthetic cover');
  await writeFile(join(trial, 'Old+Cable+Clip_backup.zip'), 'synthetic archive');
  // Keep Vite's process-level shutdown handlers out of the fixture owner.
  await ready(start(['--input-type=module', '-e', `
    import { createServer } from 'vite';
    const web = await createServer({ envDir: false, mode: 'synthetic',
      server: { host: process.env.PANTRY_E2E_WEB_BIND ?? '127.0.0.1' } });
    await web.listen();
  `], 'apps/web'), baseURL);
  if (process.argv.includes('--serve')) {
    // Separate host browser: expose only generated fixture parameters, in the private fixture directory.
    await writeFile(join(root, 'browser.json'), JSON.stringify({ password, managed }), { mode: 0o600 });
    console.log(`Synthetic fixture ready: ${root}/browser.json`);
    if (!stop.signal.aborted) await once(stop.signal, 'abort');
  } else {
    const [code] = await once(start(['node_modules/@playwright/test/cli.js', 'test', 'tests/browser', '--workers=1']), 'exit', { signal: stop.signal });
    assert.equal(code, 0, 'Browser journeys failed');
  }
} finally {
  provider.close();
  for (const child of children.reverse()) {
    if (child.exitCode === null && child.signalCode === null) {
      const stopped = once(child, 'exit');
      child.kill('SIGTERM');
      await stopped;
    }
  }
  try {
    if (created) await admin.query(`DROP DATABASE ${dbName}`);
  } finally {
    await Promise.all([admin.end(), rm(root, { recursive: true })]);
  }
}
