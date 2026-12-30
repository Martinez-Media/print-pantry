// After building the API and migrating the isolated test DB:
// TEST_DATABASE_URL=.../print_pantry_test node scripts/catalog-search-probe.mjs
import assert from 'node:assert/strict';
import process from 'node:process';
import Fastify from 'fastify';
import { createPool } from '@print-pantry/db';
import { registerCatalog } from '../apps/api/dist/catalog.js';

const url = new globalThis.URL(process.env.TEST_DATABASE_URL);
assert.equal(url.pathname, '/print_pantry_test');
const db = createPool(url.href);
const app = Fastify();
const statements = [];
const viewer = { role: 'requester', canAccessSourceFiles: false };

function* nodes(plan) {
  yield plan;
  for (const child of plan.Plans ?? []) yield* nodes(child);
}

try {
  const client = await db.connect();
  try {
    assert.equal((await client.query('SELECT current_database() AS name')).rows[0].name, 'print_pantry_test');
    await client.query('BEGIN');
    await client.query("SET LOCAL statement_timeout = '15s'");
    await client.query('SET LOCAL search_path = pg_temp, public');
    // Shadow the real catalog with session-local copies of its structure and indexes.
    for (const table of ['projects', 'categories', 'assets', 'asset_versions']) {
      await client.query(`CREATE TEMP TABLE ${table} (LIKE public.${table} INCLUDING DEFAULTS INCLUDING INDEXES) ON COMMIT DROP`);
    }
    await client.query(`
      INSERT INTO pg_temp.categories (name, relative_path)
        SELECT 'Section ' || n, 'Section ' || n FROM generate_series(0,9) n;
      INSERT INTO pg_temp.projects (id, category_id, storage_kind, relative_path, name, notes)
        SELECT n, c.id, 'managed', 'catalog/' || n, 'Project ' || n, 'internal'
        FROM generate_series(1,1000) n JOIN pg_temp.categories c ON c.name = 'Section ' || (n % 10);
      INSERT INTO pg_temp.assets (project_id, storage_kind, relative_path, project_relative_path,
        name, kind, extension, size_bytes, mtime_ms)
        SELECT p.id, 'managed', p.relative_path || '/' || n, 'hidden folder/' || n,
          'Part ' || n || '.stl', 'mesh', '.stl', 1234, 0
        FROM pg_temp.projects p CROSS JOIN generate_series(1,5) n;
      INSERT INTO pg_temp.asset_versions (asset_id, display_name, content_hash, size_bytes, mtime_ms)
        SELECT id, CASE WHEN project_id % 2 = 0 AND name = 'Part 1.stl' THEN 'sample' END,
          repeat('a',64), size_bytes, mtime_ms FROM pg_temp.assets;
      UPDATE pg_temp.assets a SET current_version_id = v.id FROM pg_temp.asset_versions v WHERE v.asset_id = a.id;
      ANALYZE pg_temp.projects; ANALYZE pg_temp.categories; ANALYZE pg_temp.assets; ANALYZE pg_temp.asset_versions;
    `);
    registerCatalog(app, {
      pool: { query(sql, params) {
        statements.push({ sql, params });
        return client.query(sql, params);
      } },
      indexer: {},
    }, { authenticate: async () => {}, operatorOnly: async () => {}, sourceFilesOnly: async () => {}, currentUser: () => viewer });
    for (const [role, access, q, page, expected] of [
      ['requester', false, 'part sample', 1, 500],
      ['requester', true, 'hidden sample', 22, 500],
      ['operator', true, 'internal', 1, 1000],
      ['requester', false, 'internal', 1, 0],
    ]) {
      Object.assign(viewer, { role, canAccessSourceFiles: access });
      statements.length = 0;
      const response = await app.inject({ url: '/catalog/projects', query: { q, page: String(page) } });
      assert.equal(response.statusCode, 200, response.body.slice(0, 200));
      assert.equal(statements.length, 1, 'One catalog SQL statement per page, excluding authentication');
      const { total, items, categories } = response.json();
      assert.equal(total, expected);
      assert.equal(items.length, Math.min(24, Math.max(0, expected - 24 * (page - 1))));
      assert.equal(categories.length, 10);
      const [{ sql, params }] = statements;
      const explain = await client.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`, params);
      const [result] = explain.rows[0]['QUERY PLAN'];
      const matches = [...nodes(result.Plan)].filter(node => node['Subplan Name'] === 'CTE matches');
      assert.equal(matches.length, 1, 'One shared match set for page and inventory');
      assert.equal(matches[0]['Actual Loops'], 1);
      assert.equal(matches[0]['Actual Rows'], expected);
      process.stdout.write(JSON.stringify({ role, access, q, page, total, statements: statements.length,
        matchPasses: matches[0]['Actual Loops'], executionMs: result['Execution Time'],
        localHits: result.Plan['Local Hit Blocks'], tempWrites: result.Plan['Temp Written Blocks'] }) + '\n');
    }
  } finally {
    try { await client.query('ROLLBACK'); }
    finally { client.release(); }
  }
} finally {
  await app.close();
  await db.end();
}
