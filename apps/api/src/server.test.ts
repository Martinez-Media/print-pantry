import { createPool, runMigrations } from '@print-pantry/db';
import { describe, expect, it, vi } from 'vitest';
import { buildServer } from './server.js';

describe('service health', () => {
  it('reports liveness without consulting the database', async () => {
    const query = vi.fn();
    const server = buildServer({ query });
    const response = await server.inject('/health');
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ok' });
    expect(query).not.toHaveBeenCalled();
    await server.close();
  });

  it('reports readiness only when PostgreSQL responds', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [{ '?column?': 1 }] });
    const server = buildServer({ query });
    const response = await server.inject('/ready');
    expect(response.json()).toEqual({ status: 'ready' });
    expect(query).toHaveBeenCalledWith('SELECT 1');
    await server.close();
  });

  it('returns 503 when PostgreSQL is unavailable', async () => {
    const server = buildServer({ query: vi.fn().mockRejectedValue(new Error('offline')) });
    const response = await server.inject('/ready');
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ status: 'unavailable' });
    await server.close();
  });

  it('rejects cross-origin and host-spoofed mutations before API handlers', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [] });
    const server = buildServer({ query }, undefined, 'https://pantry.example.test');
    for (const headers of [
      { host: 'pantry.example.test', origin: 'https://other.example.test' },
      { host: 'other.example.test', origin: 'https://pantry.example.test' },
      { host: 'pantry.example.test' },
    ]) {
      const response = await server.inject({ method: 'POST', url: '/auth/logout', headers });
      expect(response.statusCode).toBe(403);
    }
    const sameOrigin = await server.inject({
      method: 'POST', url: '/auth/logout',
      headers: { host: 'pantry.example.test', origin: 'https://pantry.example.test' },
    });
    expect(sameOrigin.statusCode).toBe(404);
    await server.close();
  });

  it('does not report production readiness before migrations', async () => {
    const server = buildServer({ query: vi.fn().mockRejectedValue(new Error('missing schema')) },
      undefined, 'https://pantry.example.test');
    expect((await server.inject('/ready')).statusCode).toBe(503);
    await server.close();
  });

  it('requires the complete release ledger on every production readiness check', async () => {
    const url = process.env.TEST_DATABASE_URL;
    if (!url || new URL(url).pathname !== '/print_pantry_test') throw new Error('Expected isolated print_pantry_test');
    await runMigrations(url);
    const pool = createPool(url);
    const client = await pool.connect();
    const server = buildServer(client, undefined, 'https://pantry.example.test');
    try {
      await client.query('BEGIN');
      expect((await server.inject('/ready')).statusCode).toBe(200);
      await client.query('SAVEPOINT valid_ledger');
      await client.query(`UPDATE drizzle.__drizzle_migrations SET hash = 'changed'
        WHERE id = (SELECT id FROM drizzle.__drizzle_migrations ORDER BY id OFFSET 1 LIMIT 1)`);
      expect((await server.inject('/ready')).statusCode).toBe(503);
      await client.query('ROLLBACK TO valid_ledger');
      await client.query('DELETE FROM drizzle.__drizzle_migrations WHERE id = (SELECT max(id) FROM drizzle.__drizzle_migrations)');
      const stale = await server.inject('/ready');
      expect(stale.statusCode).toBe(503);
      expect(stale.json()).toEqual({ status: 'unavailable' });
      expect((await server.inject('/health')).statusCode).toBe(200);
    } finally {
      await client.query('ROLLBACK');
      client.release();
      await pool.end();
      await server.close();
    }
  });
});
