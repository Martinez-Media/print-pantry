import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createPool } from '@print-pantry/db';
import { hashPassword, lockAccountChanges, validUsername } from './auth.js';

async function promptPassword(): Promise<string> {
  if (!process.stdin.isTTY || !process.stdin.setRawMode) {
    throw new Error('Password entry requires an interactive terminal; passwords are never accepted as command arguments');
  }
  process.stdout.write('New password (minimum 12 characters): ');
  process.stdin.setRawMode(true);
  process.stdin.resume();
  const bytes: number[] = [];
  try {
    for await (const chunk of process.stdin) {
      for (const byte of chunk as Buffer) {
        if (byte === 3) throw new Error('Canceled');
        if (byte === 13 || byte === 10) {
          process.stdout.write('\n');
          return Buffer.from(bytes).toString('utf8');
        }
        if (byte === 127) {
          while (bytes.length && (bytes.pop()! & 0xc0) === 0x80) { /* remove UTF-8 code point */ }
        } else {
          if (byte < 32) throw new Error('Control characters are not allowed in passwords');
          if (bytes.length >= 1024) throw new Error('Password exceeds 1024 bytes');
          bytes.push(byte);
        }
      }
    }
    throw new Error('Password input closed');
  } finally {
    process.stdin.setRawMode(false);
    process.stdin.pause();
  }
}

type AccountCommand = { action: 'create'; username: string; role: 'operator' | 'requester'; trusted: boolean }
  | { action: 'disable' | 'enable' | 'reset-password' | 'revoke-sessions'; username: string };

export function parseAccountCommand(args: string[]): AccountCommand {
  const [first, second] = args;
  if (args.length === 2 && validUsername(second) &&
      (first === 'disable' || first === 'enable' || first === 'reset-password' || first === 'revoke-sessions')) {
    return { action: first, username: second.toLowerCase() };
  }
  const createArgs = first === 'create' && args.length >= 3 ? args.slice(1) : args;
  const [username, role, flag] = createArgs;
  if (validUsername(username) && (role === 'operator' || role === 'requester') &&
      (createArgs.length === 2 || (createArgs.length === 3 && role === 'requester' && flag === '--trusted'))) {
    return { action: 'create', username: username.toLowerCase(), role, trusted: flag === '--trusted' };
  }
  throw new Error('Usage: provision.js [create] <username> <operator|requester> [--trusted (requester only)]\n' +
    '   or: provision.js <disable|enable|reset-password|revoke-sessions> <username>');
}

export async function changeAccount(
  pool: ReturnType<typeof createPool>, command: AccountCommand, readPassword = promptPassword,
): Promise<string> {
  const { action, username } = command;
  const passwordHash = action === 'create' || action === 'reset-password' ? await hashPassword(await readPassword()) : null;
  const connection = await pool.connect();
  try {
    await connection.query('BEGIN');
    await lockAccountChanges(connection);
    if (action === 'create') {
      if (command.role === 'requester' && !(await connection.query(
        "SELECT 1 FROM users WHERE role = 'operator' AND disabled_at IS NULL LIMIT 1",
      )).rows.length) {
        throw new Error('Create or recover an active operator before creating a requester');
      }
      await connection.query(
        'INSERT INTO users (id, username, password_hash, role, can_access_source_files) VALUES ($1, $2, $3, $4, $5)',
        [randomUUID(), username, passwordHash, command.role, command.trusted],
      );
      // A public request must never reserve the name needed for CLI recovery.
      await connection.query('DELETE FROM pending_accounts WHERE username = $1', [username]);
      await connection.query('COMMIT');
      return `Created ${command.role} account ${username}.`;
    }
    const { rows: [account] } = await connection.query<{ id: string; role: string; disabled_at: Date | null }>(
      'SELECT id, role, disabled_at FROM users WHERE username = $1 FOR UPDATE', [username],
    );
    if (!account) throw new Error(`Account ${username} not found`);
    if (action === 'disable' && account.role === 'operator' && !account.disabled_at &&
        !(await connection.query(
          "SELECT 1 FROM users WHERE role = 'operator' AND disabled_at IS NULL AND id <> $1 LIMIT 1", [account.id],
        )).rows.length) {
      throw new Error('Cannot disable the last active operator; create or recover another operator first');
    }
    if (action === 'disable') {
      await connection.query(
        'UPDATE users SET disabled_at = coalesce(disabled_at, now()), session_epoch = session_epoch + 1 WHERE id = $1',
        [account.id],
      );
    } else if (action === 'enable') {
      await connection.query(
        'UPDATE users SET disabled_at = NULL, session_epoch = session_epoch + 1 WHERE id = $1', [account.id],
      );
    } else if (action === 'reset-password') {
      await connection.query(
        'UPDATE users SET password_hash = $2, session_epoch = session_epoch + 1 WHERE id = $1', [account.id, passwordHash],
      );
    } else {
      await connection.query('UPDATE users SET session_epoch = session_epoch + 1 WHERE id = $1', [account.id]);
    }
    await connection.query('DELETE FROM sessions WHERE user_id = $1', [account.id]);
    await connection.query('COMMIT');
    return `Completed ${action} for ${username}; existing sessions revoked.`;
  } catch (error) {
    await connection.query('ROLLBACK');
    throw error;
  } finally {
    connection.release();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    const command = parseAccountCommand(process.argv.slice(2));
    const pool = createPool(process.env.DATABASE_URL ?? '');
    try {
      process.stdout.write(`${await changeAccount(pool, command)}\n`);
    } finally {
      await pool.end();
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Account operation failed');
    process.exitCode = 1;
  }
}
