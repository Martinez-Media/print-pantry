import { readMigrationFiles } from 'drizzle-orm/migrator';
import { fileURLToPath } from 'node:url';
import type { Pool } from 'pg';

export const releaseMigrations = fileURLToPath(new URL('../drizzle', import.meta.url));

export function readMigrationLedger(migrationsFolder: string) {
  const migrations = readMigrationFiles({ migrationsFolder });
  if (!migrations.length) throw new Error('No Print Pantry migration files were found');
  return migrations.map(({ hash, folderMillis }, index) => {
    // Drizzle applies only entries newer than the last recorded timestamp.
    if (!Number.isSafeInteger(folderMillis) || folderMillis <= (migrations[index - 1]?.folderMillis ?? 0)) {
      throw new Error('Print Pantry migration timestamps must increase in journal order');
    }
    return { hash, created_at: String(folderMillis) };
  });
}

type Ledger = ReturnType<typeof readMigrationLedger>;

export async function assertMigrationLedger(
  client: Pick<Pool, 'query'>, expected: Ledger, mode: 'prefix' | 'head',
) {
  const { rows } = await client.query<Ledger[number]>(
    `SELECT hash, created_at::text FROM drizzle.__drizzle_migrations ORDER BY id LIMIT ${expected.length + 1}`,
  );
  if (!rows.length || rows.length > expected.length || (mode === 'head' && rows.length !== expected.length) ||
      rows.some(({ hash, created_at }, i) => hash !== expected[i].hash || created_at !== expected[i].created_at)) {
    throw new Error(`Print Pantry migration history does not match the release ${mode}`);
  }
}

let releaseLedger: Ledger | undefined;

export function assertMigrationHead(client: Pick<Pool, 'query'>) {
  // Cache only the immutable release files, never the database result.
  releaseLedger ??= readMigrationLedger(releaseMigrations);
  return assertMigrationLedger(client, releaseLedger, 'head');
}
