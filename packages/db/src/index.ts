import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from './schema.js';

export { schema };
export { runMigrations } from './migrate.js';
export { assertMigrationHead } from './migration-ledger.js';
export { inTransaction, transaction, withAdvisoryLock, withLockedClient } from './connection.js';
export const libraryMutationLock = 98420;

export function createPool(connectionString: string): Pool {
  if (!connectionString) throw new Error('DATABASE_URL is required');
  return new Pool({ connectionString, connectionTimeoutMillis: 3000 });
}

export function createDatabase(pool: Pool) {
  return drizzle(pool, { schema });
}
