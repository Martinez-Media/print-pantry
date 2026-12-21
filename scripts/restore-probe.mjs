import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { createPool, runMigrations } from '@print-pantry/db';
import { hashPassword } from '../apps/api/dist/auth.js';
import { buildServer } from '../apps/api/dist/server.js';

const url = new globalThis.URL(process.env.DATABASE_URL);
const seed = process.argv[2] === 'seed';
assert.ok(seed || process.argv[2] === 'download');
assert.equal(url.hostname, '127.0.0.1');
assert.equal(url.pathname, seed ? '/print_pantry_restore_source_fixture' : '/print_pantry_restore_fixture');
const bytes = 'solid lamp\nendsolid lamp\n';
const password = 'Generated restore drill operator';
const db = createPool(url.href);
try {
  if (seed) {
    const values = [createHash('sha256').update(bytes).digest('hex'), bytes.length, 1700000000000];
    await db.query('UPDATE asset_versions SET content_hash=$1, size_bytes=$2, mtime_ms=$3 WHERE id IN (SELECT current_version_id FROM assets)', values);
    await db.query("UPDATE assets SET storage_kind='managed', content_hash=$1, size_bytes=$2, mtime_ms=$3", values);
    await db.query("UPDATE projects SET storage_kind='managed', english_title='Reviewed lamp'");
    await db.query("UPDATE users SET password_hash=$1 WHERE username='synthetic-operator'", [await hashPassword(password)]);
  } else {
    // Opening this DB through the normal migrator also validates its restored ledger.
    await runMigrations(url.href);
    const root = await mkdtemp(join(tmpdir(), 'print-pantry-restored-'));
    try {
      assert.equal(spawnSync('tar', ['-C', root, '-xf', '-'], { stdio: 'inherit' }).status, 0);
      const server = buildServer(db, { pool: db, managedRoot: root, secureCookie: false,
        indexer: { getStatus: () => ({ running: false, lastScan: null }) } });
      try {
        const login = await server.inject({ method: 'POST', url: '/auth/login', payload: { username: 'synthetic-operator', password } });
        assert.equal(login.statusCode, 200);
        const detail = await server.inject({ url: '/catalog/projects/1', headers: { cookie: login.headers['set-cookie'].split(';')[0] } });
        assert.equal(detail.json().project.originalName, 'Synthetic Lamp');
        assert.equal(detail.json().project.englishTitle, 'Reviewed lamp');
        const response = await server.inject({ url: '/catalog/assets/00000000-0000-4000-8000-000000000003/download?versionId=00000000-0000-4000-8000-000000000005',
          headers: { cookie: login.headers['set-cookie'].split(';')[0] } });
        assert.equal(response.statusCode, 200, response.body);
        assert.equal(response.body, bytes);
      } finally { await server.close(); }
    } finally { await rm(root, { recursive: true }); }
  }
} finally { await db.end(); }
