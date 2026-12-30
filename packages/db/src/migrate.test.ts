import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import { createDatabase, createPool, schema } from './index.js';
import { runMigrations } from './migrate.js';
import { assertMigrationLedger, readMigrationLedger, releaseMigrations } from './migration-ledger.js';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('TEST_DATABASE_URL must point to an isolated test database');
if (new URL(url).pathname !== '/print_pantry_test') throw new Error('TEST_DATABASE_URL must target print_pantry_test');

const pool = createPool(url);
afterAll(async () => pool.end());

describe('versioned PostgreSQL migrations', () => {
  it('preserves existing Studio compatibility independently of future printer renames', async () => {
    const sql = await readFile(new URL('../drizzle/0028_printer_model.sql', import.meta.url), 'utf8');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`CREATE TEMP TABLE printers (name text);
        INSERT INTO printers VALUES ('Workshop X1 Carbon'), ('x1c-2'), ('X1Clone'), ('Other')`);
      await client.query(sql);
      await client.query("UPDATE printers SET name='Renamed' WHERE name='Workshop X1 Carbon'");
      expect((await client.query('SELECT name, model FROM printers ORDER BY name COLLATE "C"')).rows).toEqual([
        { name: 'Other', model: 'other' }, { name: 'Renamed', model: 'x1c' },
        { name: 'X1Clone', model: 'other' }, { name: 'x1c-2', model: 'x1c' },
      ]);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('packages exactly the release migration tree, without stale or nested copies from prior builds', async () => {
    const compiled = join(releaseMigrations, '..', 'dist', 'drizzle');
    const files = async (root: string) => (await readdir(root, { recursive: true })).sort();
    const expected = await files(releaseMigrations);
    expect(await files(compiled)).toEqual(expected);
    for (const file of expected.filter(path => path.endsWith('.sql') || path.endsWith('.json'))) {
      expect(await readFile(join(compiled, file), 'utf8'), file).toBe(await readFile(join(releaseMigrations, file), 'utf8'));
    }
  });

  it('adds private edit history to populated projects without replacing assets or permitting partial publication', async () => {
    await runMigrations(url);
    const namespace = `edit_upgrade_${randomUUID().replaceAll('-', '')}`;
    const sql = await readFile(new URL('../drizzle/0020_project_edits.sql', import.meta.url), 'utf8');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`CREATE SCHEMA "${namespace}"`);
      await client.query(`SET LOCAL search_path TO "${namespace}"`);
      await client.query(`
        CREATE TABLE projects (id bigint PRIMARY KEY);
        CREATE TABLE users (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
        CREATE TABLE assets (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), project_id bigint REFERENCES projects(id));
        CREATE TABLE asset_versions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), asset_id uuid REFERENCES assets(id));
        INSERT INTO projects VALUES (9007199254740993);
        INSERT INTO users DEFAULT VALUES;
        INSERT INTO assets (project_id) SELECT id FROM projects;
        INSERT INTO asset_versions (asset_id) SELECT id FROM assets;
      `);
      const inventory = () => client.query('SELECT * FROM assets a JOIN asset_versions v ON v.asset_id=a.id');
      const before = await inventory();
      await client.query(sql.replaceAll('"public".', `"${namespace}".`));
      expect((await inventory()).rows).toEqual(before.rows);
      expect((await client.query('SELECT * FROM project_edits')).rowCount).toBe(0);
      await client.query(`INSERT INTO project_edits
        (id,project_id,upload_key,ordinal,name,published_name,content_hash,size_bytes,mtime_ms,storage,created_by)
        SELECT gen_random_uuid(),p.id,gen_random_uuid(),1,'part.stl','part (edit 1).stl','fixture',134,0,'{}',u.id FROM projects p, users u`);
      await expect(client.query('UPDATE project_edits SET published_at=now()')).rejects.toMatchObject({ code: '23514' });
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('keeps every migration SQL file and schema snapshot in journal order', async () => {
    const meta = join(releaseMigrations, 'meta');
    const { entries }: { entries: { idx: number; tag: string }[] } =
      JSON.parse(await readFile(join(meta, '_journal.json'), 'utf8'));
    const sql = (await readdir(releaseMigrations)).filter(name => name.endsWith('.sql')).sort();
    const snapshots = (await readdir(meta)).filter(name => name.endsWith('_snapshot.json')).sort();
    expect(sql).toEqual(entries.map(entry => `${entry.tag}.sql`));
    expect(snapshots).toHaveLength(entries.length);
    let previous = '00000000-0000-0000-0000-000000000000';
    for (const [index, entry] of entries.entries()) {
      const prefix = String(index).padStart(4, '0');
      expect(entry.idx).toBe(index);
      expect(entry.tag.split('_')[0]).toBe(prefix);
      expect(snapshots[index]).toBe(`${prefix}_snapshot.json`);
      const snapshot = JSON.parse(await readFile(join(meta, snapshots[index]), 'utf8'));
      expect(snapshot.id, snapshots[index]).toEqual(expect.any(String));
      expect(snapshot.prevId, snapshots[index]).toBe(previous);
      previous = snapshot.id;
    }
  });

  it('converts populated UUID projects and their foreign keys without losing content', async () => {
    const namespace = `id_transition_${randomUUID().replaceAll('-', '')}`;
    const sql = await readFile(new URL('../drizzle/0006_red_virginia_dare.sql', import.meta.url), 'utf8');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`CREATE SCHEMA "${namespace}"`);
      await client.query(`SET LOCAL search_path TO "${namespace}", public`);
      await client.query(`
        CREATE TABLE projects (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), created_at timestamptz DEFAULT now(), name text);
        CREATE TABLE assets (id uuid PRIMARY KEY, project_id uuid NOT NULL,
          CONSTRAINT assets_project_id_projects_id_fk FOREIGN KEY (project_id) REFERENCES projects(id));
        CREATE TABLE print_requests (id uuid PRIMARY KEY, project_id uuid NOT NULL,
          CONSTRAINT print_requests_project_id_projects_id_fk FOREIGN KEY (project_id) REFERENCES projects(id));
      `);
      const oldId = randomUUID();
      const assetId = randomUUID();
      const requestId = randomUUID();
      await client.query('INSERT INTO projects (id, name) VALUES ($1,$2)', [oldId, 'Keep original project']);
      await client.query('INSERT INTO assets (id, project_id) VALUES ($1,$2)', [assetId, oldId]);
      await client.query('INSERT INTO print_requests (id, project_id) VALUES ($1,$2)', [requestId, oldId]);
      await client.query(sql.replace('"public"."project_id_seq"', `"${namespace}"."project_id_seq"`));
      const result = await client.query(`
        SELECT p.id, p.name, a.id AS asset_id, r.id AS request_id
        FROM projects p JOIN assets a ON a.project_id = p.id JOIN print_requests r ON r.project_id = p.id
      `);
      expect(result.rows).toEqual([{ id: '1', name: 'Keep original project', asset_id: assetId, request_id: requestId }]);
      const added = await client.query("INSERT INTO projects (name) VALUES ('New project') RETURNING id");
      expect(added.rows[0].id).toBe('2');
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('refuses unrelated schemas before writing migration state', async () => {
    await pool.query('CREATE SCHEMA pgarchive');
    try {
      await expect(runMigrations(url)).rejects.toThrow('dedicated Print Pantry database');
      const result = await pool.query(
        "SELECT count(*)::int AS count FROM pg_namespace WHERE nspname = 'pgarchive'",
      );
      expect(result.rows[0].count).toBe(1);
    } finally {
      await pool.query('DROP SCHEMA pgarchive');
    }
  });

  it('applies idempotently and supports typed reads and writes', async () => {
    await runMigrations(url);
    await runMigrations(url);
    const key = randomUUID();
    const db = createDatabase(pool);
    try {
      await db.insert(schema.appMetadata).values({ key, value: 'test' });
      const records = await db.select().from(schema.appMetadata).where(eq(schema.appMetadata.key, key));
      expect(records).toHaveLength(1);
      expect(records[0].value).toBe('test');
      expect(records[0].updatedAt).toBeInstanceOf(Date);
      const indexes = await pool.query<{ indexname: string }>(`
        SELECT indexname FROM pg_indexes
        WHERE schemaname = current_schema()
          AND indexname IN ('projects_search_idx', 'assets_search_idx', 'categories_search_idx')
      `);
      expect(indexes.rows.map((row) => row.indexname).sort()).toEqual([
        'assets_search_idx', 'categories_search_idx', 'projects_search_idx',
      ]);
    } finally {
      await db.delete(schema.appMetadata).where(eq(schema.appMetadata.key, key));
    }
  });

  it('permits only a nonempty, ordered prefix of release hashes and timestamps before upgrade', async () => {
    await runMigrations(url);
    const expected = readMigrationLedger(releaseMigrations);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SAVEPOINT full_ledger');
      const prefix = () => assertMigrationLedger(client, expected, 'prefix');
      await client.query('DELETE FROM drizzle.__drizzle_migrations WHERE id = (SELECT max(id) FROM drizzle.__drizzle_migrations)');
      await prefix();
      for (const change of [
        'UPDATE drizzle.__drizzle_migrations SET created_at = created_at + 1 WHERE id = (SELECT min(id) FROM drizzle.__drizzle_migrations)',
        'UPDATE drizzle.__drizzle_migrations SET id = -id',
        'INSERT INTO drizzle.__drizzle_migrations (id, hash, created_at) VALUES (2147483647, \'future\', 9999999999999)',
        'DELETE FROM drizzle.__drizzle_migrations',
      ]) {
        await client.query('ROLLBACK TO full_ledger');
        await client.query(change);
        await expect(prefix()).rejects.toThrow('migration history');
      }
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('stores typed accounts and expiry-bound hashed sessions', async () => {
    const username = `test-${randomUUID()}`;
    const [user] = await createDatabase(pool).insert(schema.users).values({
      username, passwordHash: 'fixture-hash', role: 'requester',
    }).returning();
    try {
      const [session] = await createDatabase(pool).insert(schema.sessions).values({
        userId: user.id, tokenHash: randomUUID(), expiresAt: new Date(Date.now() + 60_000),
      }).returning();
      try {
        expect(session).toMatchObject({ userId: user.id, expiresAt: expect.any(Date) });
      } finally {
        await createDatabase(pool).delete(schema.sessions).where(eq(schema.sessions.id, session.id));
      }
    } finally {
      await createDatabase(pool).delete(schema.users).where(eq(schema.users.id, user.id));
    }
  });
});
