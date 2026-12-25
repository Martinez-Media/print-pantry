import { randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import type { AccountAccess, AccountDirectory } from '@print-pantry/contracts';
import { transaction } from '@print-pantry/db';
import {
  type createAuth, createAttemptLimit, hashPassword, lockAccountChanges, tokenHash, validPassword, validUsername,
} from './auth.js';

class AccountError extends Error {
  constructor(readonly statusCode: number, message: string) { super(message); }
}

function fields(body: unknown, ...keys: string[]): Record<string, unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).length !== keys.length || !keys.every(key => Object.hasOwn(body, key))) {
    throw new AccountError(400, 'Invalid account request');
  }
  return body as Record<string, unknown>;
}

function usernameFor(value: unknown) {
  if (!validUsername(value)) throw new AccountError(400, 'Invalid username');
  return value.toLowerCase();
}

function accessFor(value: unknown): AccountAccess {
  if (value !== 'requester' && value !== 'trusted' && value !== 'operator') {
    throw new AccountError(400, 'Choose an access level');
  }
  return value;
}

function passwordFor(value: unknown) {
  if (!validPassword(value)) throw new AccountError(400, 'Password must be at least 12 characters and no more than 1024 bytes');
  return hashPassword(value);
}

async function reserve(client: PoolClient, username: string, credential: { id: string; passwordHash: string } | {
  tokenHash: string; access: AccountAccess;
}) {
  await client.query('DELETE FROM pending_accounts WHERE username = $1 AND expires_at <= statement_timestamp()', [username]);
  const invite = 'tokenHash' in credential;
  const result = await client.query<{ expires_at: Date | null }>(
    `INSERT INTO pending_accounts (username, password_hash, token_hash, access, expires_at, id)
     SELECT $1, $2, $3, $4, CASE WHEN $3::text IS NOT NULL THEN statement_timestamp() + interval '24 hours' END, $5
     WHERE NOT EXISTS (SELECT 1 FROM users WHERE username = $1)
     ON CONFLICT (username) DO NOTHING RETURNING expires_at`,
    [username, invite ? null : credential.passwordHash, invite ? credential.tokenHash : null, invite ? credential.access : null,
      invite ? randomUUID() : credential.id],
  );
  return result.rows[0]?.expires_at;
}

async function activate(client: PoolClient, username: string, passwordHash: string, access: AccountAccess) {
  const result = await client.query(
    `INSERT INTO users (username, password_hash, role, can_access_source_files)
     VALUES ($1, $2, $3, $4) ON CONFLICT (username) DO NOTHING`,
    [username, passwordHash, access === 'operator' ? 'operator' : 'requester', access === 'trusted'],
  );
  return result.rowCount === 1;
}

export function registerAccounts(server: FastifyInstance, pool: Pool, auth: ReturnType<typeof createAuth>) {
  const bodyLimit = 8192;
  const operator = { bodyLimit, onRequest: auth.operatorOnly };
  const decision = {
    ...operator, schema: { params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } },
  };
  const stale = () => new AccountError(409, 'This item is no longer available. Refresh the account list.');

  function change<T>(actor: FastifyRequest | null, work: (client: PoolClient) => Promise<T>) {
    return transaction(pool, async client => {
      await lockAccountChanges(client);
      // CLI revocation or disablement may have completed while this request waited for the lock.
      if (actor && !await auth.stillOperator(client, actor)) throw new AccountError(401, 'Session expired; sign in again');
      return work(client);
    });
  }

  server.register(async routes => {
    routes.setErrorHandler((error, request, reply) => {
      if (error instanceof AccountError) return reply.code(error.statusCode).send({ error: error.message });
      if (error instanceof Error && 'statusCode' in error && typeof error.statusCode === 'number' &&
          error.statusCode >= 400 && error.statusCode < 500) {
        return reply.code(error.statusCode).send({ error: 'Invalid account request' });
      }
      request.log.error('Account operation failed');
      return reply.code(500).send({ error: 'Account operation failed' });
    });

    routes.post('/auth/signup', {
      bodyLimit, onRequest: createAttemptLimit('Too many account requests; try again later').check,
    }, async (request, reply) => {
      const body = fields(request.body, 'username', 'password');
      const username = usernameFor(body.username);
      // Do the same expensive work for existing, pending and available names.
      const passwordHash = await passwordFor(body.password);
      // Only a newly saved request will match this receipt. Never return a prior applicant's code.
      const id = randomUUID();
      await change(null, client => reserve(client, username, { id, passwordHash }));
      return reply.header('Cache-Control', 'private, no-store').code(202).send({ code: id.slice(0, 8) });
    });

    routes.post('/auth/setup', {
      bodyLimit, onRequest: createAttemptLimit('Too many setup attempts; try again later').check,
    }, async (request, reply) => {
      const { token, password } = fields(request.body, 'token', 'password');
      const invalid = new AccountError(400, 'This setup link is invalid or expired');
      if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) throw invalid;
      const passwordHash = await passwordFor(password);
      const username = await change(null, async client => {
        const { rows: [invitation] } = await client.query<{ username: string; access: AccountAccess }>(
          `DELETE FROM pending_accounts WHERE token_hash = $1 AND expires_at > statement_timestamp()
           RETURNING username, access`, [tokenHash(token)],
        );
        if (!invitation || !await activate(client, invitation.username, passwordHash, invitation.access)) throw invalid;
        return invitation.username;
      });
      return reply.header('Cache-Control', 'private, no-store').code(201).send({ username });
    });

    routes.get('/accounts', operator, async () => transaction(pool, async client => {
      const users = await client.query<AccountDirectory['users'][number]>(
        `SELECT id, username, disabled_at IS NOT NULL AS disabled,
           CASE WHEN role = 'operator' THEN 'operator' WHEN can_access_source_files THEN 'trusted' ELSE 'requester' END AS access
         FROM users ORDER BY username`,
      );
      const pending = await client.query<{ id: string; username: string; created_at: Date }>(
        'SELECT id, username, created_at FROM pending_accounts WHERE password_hash IS NOT NULL ORDER BY created_at, id',
      );
      const invitations = await client.query<{ id: string; username: string; access: AccountAccess; expires_at: Date }>(
        'SELECT id, username, access, expires_at FROM pending_accounts WHERE expires_at > now() ORDER BY expires_at, id',
      );
      return {
        users: users.rows,
        pending: pending.rows.map(({ id, username, created_at }) => ({ id, username, createdAt: created_at.toISOString() })),
        invitations: invitations.rows.map(({ id, username, access, expires_at }) =>
          ({ id, username, access, expiresAt: expires_at.toISOString() })),
      } satisfies AccountDirectory;
    }, true));

    routes.post('/accounts/invite', { ...operator, onRequest: auth.recentOperator }, async (request, reply) => {
      const body = fields(request.body, 'username', 'access');
      const username = usernameFor(body.username);
      const access = accessFor(body.access);
      const token = randomBytes(32).toString('base64url');
      const expiresAt = await change(request, client => reserve(client, username, { tokenHash: tokenHash(token), access }));
      if (!expiresAt) throw new AccountError(409, 'Username already in use or pending');
      return reply.code(201).send({ token, expiresAt: expiresAt.toISOString() });
    });

    routes.post<{ Params: { id: string } }>('/accounts/:id/approve', { ...decision, onRequest: auth.recentOperator }, async (request, reply) => {
      const access = accessFor(fields(request.body, 'access').access);
      await change(request, async client => {
        const { rows: [pending] } = await client.query<{ username: string; password_hash: string }>(
          `DELETE FROM pending_accounts WHERE id = $1 AND password_hash IS NOT NULL RETURNING username, password_hash`,
          [request.params.id],
        );
        if (!pending || !await activate(client, pending.username, pending.password_hash, access)) throw stale();
      });
      return reply.code(204).send();
    });

    for (const action of ['decline', 'revoke']) {
      routes.post<{ Params: { id: string } }>(`/accounts/:id/${action}`, decision, async (request, reply) => {
        fields(request.body);
        const result = await change(request, client => client.query(
          action === 'decline' ? 'DELETE FROM pending_accounts WHERE id = $1 AND password_hash IS NOT NULL'
            : 'DELETE FROM pending_accounts WHERE id = $1 AND expires_at > statement_timestamp()',
          [request.params.id],
        ));
        if (!result.rowCount) throw stale();
        return reply.code(204).send();
      });
    }
  });
}
