import { afterAll, expect, it } from 'vitest';
import { createPool, inTransaction, withAdvisoryLock, withLockedClient } from './index.js';

const url = process.env.TEST_DATABASE_URL;
if (!url || new URL(url).pathname !== '/print_pantry_test') throw new Error('Use an isolated print_pantry_test database');
const pool = createPool(url);
afterAll(() => pool.end());

it('destroys a pooled session after a nested unlock fails even if the outer operation catches it', async () => {
  const busy = (): never => { throw new Error('Unexpected lock contention'); };
  const key = { namespace: 98761, id: 'connection-cleanup' };
  const pid = await withLockedClient(pool, 98762, async client => {
    await expect(withAdvisoryLock(client, key, async tx => {
      await tx.query('SELECT pg_advisory_unlock(hashtextextended($1, $2::bigint))', [key.id, key.namespace]);
    }, busy)).rejects.toThrow('did not confirm');
    return (await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
  }, busy);
  expect((await pool.query('SELECT pg_backend_pid() AS pid')).rows[0].pid).not.toBe(pid);
});

it('releases a lock after a transaction fails and distinguishes contention from execution', async () => {
  const busy = () => 'busy';
  await expect(withLockedClient(pool, 98763, async client => {
    expect(await withLockedClient(pool, 98763, async () => 'wrong owner', busy)).toBe('busy');
    return inTransaction(client, async tx => {
      await tx.query('SELECT 1/0');
      return 'unreachable';
    });
  }, busy)).rejects.toThrow('division by zero');
  expect(await withLockedClient(pool, 98763, async () => 'acquired', busy)).toBe('acquired');
});
