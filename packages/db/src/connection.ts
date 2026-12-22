import type { Pool, PoolClient } from 'pg';

type Work<T> = (client: PoolClient) => Promise<T>;
type Lock = number | { id: string; namespace: number };

// A nested lock or transaction may fail cleanup even when its caller handles
// the error. Only the owner of the checkout should release the connection.
const discard = new WeakSet<PoolClient>();

async function checkedOut<T>(pool: Pool, work: Work<T>) {
  const client = await pool.connect();
  try { return await work(client); }
  finally { client.release(discard.has(client)); }
}

export async function inTransaction<T>(client: PoolClient, work: Work<T>, readOnly = false) {
  try {
    await client.query(readOnly ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try { await client.query('ROLLBACK'); }
    catch (cleanup) {
      discard.add(client);
      throw new AggregateError([error, cleanup], 'Transaction failed and rollback could not be confirmed');
    }
    throw error;
  }
}

export function transaction<T>(pool: Pool, work: Work<T>, readOnly = false) {
  return checkedOut(pool, client => inTransaction(client, work, readOnly));
}

export async function withAdvisoryLock<T>(
  client: PoolClient, lock: Lock, work: Work<T>, busy: () => T,
): Promise<T> {
  const key = typeof lock === 'number' ? '$1::bigint' : 'hashtextextended($1,$2::bigint)';
  const values = typeof lock === 'number' ? [lock] : [lock.id, lock.namespace];
  let claimed: boolean;
  try {
    const result = await client.query<{ locked: boolean }>(`SELECT pg_try_advisory_lock(${key}) AS locked`, values);
    claimed = result.rows[0].locked;
  } catch (error) {
    discard.add(client);
    throw error;
  }
  if (!claimed) return busy();
  async function unlock() {
    try {
      const result = await client.query<{ unlocked: boolean }>(`SELECT pg_advisory_unlock(${key}) AS unlocked`, values);
      if (!result.rows[0]?.unlocked) throw new Error('Database did not confirm advisory lock release');
    } catch (error) {
      discard.add(client);
      throw error;
    }
  }
  try { return await work(client); }
  finally { await unlock(); }
}

export function withLockedClient<T>(pool: Pool, lock: Lock, work: Work<T>, busy: () => T) {
  return checkedOut(pool, client => withAdvisoryLock(client, lock, work, busy));
}
