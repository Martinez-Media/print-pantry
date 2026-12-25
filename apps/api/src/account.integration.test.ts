import { createHash, randomUUID } from 'node:crypto';
import type { AccountDirectory } from '@print-pantry/contracts';
import { createPool, runMigrations } from '@print-pantry/db';
import Fastify from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { registerAccounts } from './accounts.js';
import { createAuth } from './auth.js';
import { changeAccount, parseAccountCommand } from './provision.js';

const url = process.env.TEST_DATABASE_URL;
if (!url || new URL(url).pathname !== '/print_pantry_test') {
  throw new Error('TEST_DATABASE_URL must target an isolated print_pantry_test database');
}

it('parses maintenance commands targeting the documented operator username', () => {
  for (const action of ['disable', 'enable', 'reset-password', 'revoke-sessions']) {
    expect(parseAccountCommand([action, 'operator'])).toEqual({ action, username: 'operator' });
  }
  expect(parseAccountCommand(['create', 'disable', 'operator'])).toMatchObject({ action: 'create', username: 'disable' });
  expect(() => parseAccountCommand(['reset-password', 'operator', 'not-a-cli-password'])).toThrow('Usage');
});

it('administers account lifecycle without retaining valid sessions or disabling the last operator', async () => {
  await runMigrations(url);
  const pool = createPool(url);
  const server = Fastify();
  createAuth(server, pool, true);
  const suffix = randomUUID().slice(0, 8);
  const [operator, second, restricted, trusted] = ['primary', 'backup', 'guest', 'trusted'].map((name) => `${name}-${suffix}`);
  const names = [operator, second, restricted, trusted];
  const initial = 'old synthetic passphrase';
  const replacement = 'new synthetic passphrase';
  const change = (...args: string[]) => changeAccount(pool, parseAccountCommand(args), async () => initial);
  const signIn = (username: string, password = initial) => server.inject({
    method: 'POST', url: '/auth/login', payload: { username, password }, remoteAddress: username,
  });

  const check = (cookie: string) => server.inject({ url: '/auth/me', headers: { cookie } });
  const cookieFrom = (response: Awaited<ReturnType<typeof signIn>>) => {
    expect(response.statusCode).toBe(200);
    return String(response.headers['set-cookie']).split(';')[0];
  };
  try {
    await change(operator, 'operator');
    await change(restricted, 'requester');
    await change(trusted, 'requester', '--trusted');
    const operatorLogin = await signIn(operator);
    expect(operatorLogin.headers['set-cookie']).toMatch(/HttpOnly; SameSite=Strict; Max-Age=\d+; Secure$/);
    expect(operatorLogin.json().user.canAccessSourceFiles).toBe(true);
    expect((await signIn(trusted)).json().user.canAccessSourceFiles).toBe(true);
    const remembered = (username: string) => server.inject({ method: 'POST', url: '/auth/login',
      payload: { username, password: initial, remember: true } });
    for (const username of [operator, trusted]) {
      expect((await remembered(username)).headers['set-cookie']).toContain('Max-Age=1209600;');
    }
    const personal = await remembered(restricted);
    expect(personal.headers['set-cookie']).toContain('Max-Age=2592000;');
    const lifetime = await pool.query(`SELECT round(extract(epoch FROM (expires_at-created_at))/86400)::int AS days
      FROM sessions WHERE user_id=$1`, [personal.json().user.id]);
    expect(lifetime.rows).toEqual([{ days: 30 }]);
    const wrongAccount = await server.inject({ method: 'POST', url: '/auth/login',
      payload: { username: operator, password: initial, resumeUserId: personal.json().user.id } });
    expect(wrongAccount.statusCode).toBe(401);
    expect(wrongAccount.headers['set-cookie']).toBeUndefined();
    const otherSession = await server.inject({ url: '/auth/me', headers: {
      cookie: cookieFrom(operatorLogin), 'x-expected-user': personal.json().user.id,
    } });
    expect(otherSession.json().code).toBe('account_changed');
    const guest = await signIn(restricted);
    expect(guest.headers['set-cookie']).toContain('Max-Age=1209600;');
    expect(guest.json().user.canAccessSourceFiles).toBe(false);
    const firstCookie = cookieFrom(guest);
    const secondCookie = cookieFrom(await signIn(restricted));
    await change('revoke-sessions', restricted);
    expect((await check(firstCookie)).statusCode).toBe(401);
    expect((await check(secondCookie)).statusCode).toBe(401);
    const thirdCookie = cookieFrom(await signIn(restricted));
    await changeAccount(pool, parseAccountCommand(['reset-password', restricted]), async () => replacement);
    expect((await check(thirdCookie)).statusCode).toBe(401);
    expect((await signIn(restricted)).statusCode).toBe(401);
    const fourthCookie = cookieFrom(await signIn(restricted, replacement));
    await change('disable', restricted);
    expect((await check(fourthCookie)).statusCode).toBe(401);
    const denied = await signIn(restricted, replacement);
    expect(denied.statusCode).toBe(401);
    expect(denied.headers['set-cookie']).toBeUndefined();
    await change('enable', restricted);
    expect((await signIn(restricted, replacement)).statusCode).toBe(200);
    expect((await check(fourthCookie)).statusCode).toBe(401);

    await change(second, 'operator');
    const attempts = await Promise.allSettled([change('disable', operator), change('disable', second)]);
    expect(attempts.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
    expect(attempts.find(({ status }) => status === 'rejected')).toMatchObject({
      reason: expect.objectContaining({ message: expect.stringContaining('Cannot disable the last active operator') }),
    });
    const disabled = attempts[0].status === 'fulfilled' ? operator : second;
    await change('enable', disabled);
    expect((await signIn(disabled)).statusCode).toBe(200);
  } finally {
    await server.close();
    try {
      await pool.query('DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE username = ANY($1))', [names]);
      await pool.query('DELETE FROM users WHERE username = ANY($1)', [names]);
    } finally {
      await pool.end();
    }
  }
});

describe('account requests and setup links', () => {
  const pool = createPool(url);
  const server = Fastify();
  const suffix = randomUUID().slice(0, 8);
  const names = new Set<string>();
  function name(prefix: string) {
    const username = `${prefix}-${suffix}`;
    names.add(username);
    return username;
  }
  const owner = name('owner');
  const password = 'synthetic test password';
  const other = 'another test password';
  let cookie: string;
  const post = (url: string, payload: object, session = '', remoteAddress = randomUUID().toString()) =>
    server.inject({ method: 'POST', url, payload, headers: { cookie: session }, remoteAddress });
  const signup = (username: string, value = password) => post('/auth/signup', { username, password: value });
  const login = (username: string, value = password) => post('/auth/login', { username, password: value });
  const setup = (token: string, value = password) => post('/auth/setup', { token, password: value });
  const invite = (username: string, access = 'requester') => post('/accounts/invite', { username, access }, cookie);
  const decide = (id: string, action: string, access?: string) =>
    post(`/accounts/${id}/${action}`, access ? { access } : {}, cookie);
  const directory = async () => {
    const response = await server.inject({ url: '/accounts', headers: { cookie } });
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toContain('no-store');
    return response.json<AccountDirectory>();
  };
  const provision = (...args: string[]) => changeAccount(pool, parseAccountCommand(args), async () => other);

  beforeAll(async () => {
    await runMigrations(url);
    const auth = createAuth(server, pool, true);
    server.addHook('preHandler', async request => {
      if (request.headers['x-test-revoke']) await provision('revoke-sessions', name('revoked'));
    });
    registerAccounts(server, pool, auth);
    await provision(owner, 'operator');
    cookie = String((await login(owner, other)).headers['set-cookie']).split(';')[0];
  });

  afterAll(async () => {
    await server.close();
    try {
      await pool.query('DELETE FROM pending_accounts WHERE username = ANY($1)', [[...names]]);
      await pool.query('DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE username = ANY($1))', [[...names]]);
      await pool.query('DELETE FROM users WHERE username = ANY($1)', [[...names]]);
    } finally {
      await pool.end();
    }
  });

  it('keeps signup private and inactive, and uses the original password only after one approval', async () => {
    const username = name('guest');
    const receipt = await signup(username.toUpperCase());
    expect(receipt.statusCode).toBe(202);
    expect(receipt.headers['set-cookie']).toBeUndefined();
    for (const duplicate of [username, owner]) {
      const response = await signup(duplicate, other);
      expect(response.statusCode).toBe(202);
      expect(response.json()).toEqual({ code: expect.stringMatching(/^[a-f0-9]{8}$/) });
      expect(response.json().code).not.toBe(receipt.json().code);
    }
    expect((await login(username)).statusCode).toBe(401);
    expect((await invite(username)).statusCode).toBe(409);
    expect((await invite(owner)).statusCode).toBe(409);
    const { users, pending } = await directory();
    expect(users.some(user => user.username === username)).toBe(false);
    expect(pending.filter(row => [username, owner].includes(row.username))).toEqual([
      { id: expect.any(String), username, createdAt: expect.any(String) },
    ]);
    const { id } = pending.find(row => row.username === username)!;
    expect(receipt.json()).toEqual({ code: id.slice(0, 8) });
    expect((await pool.query('SELECT password_hash FROM pending_accounts WHERE id=$1', [id])).rows[0].password_hash)
      .toMatch(/^scrypt\$/);
    expect((await decide(id, 'revoke')).statusCode).toBe(409);
    expect((await decide(id, 'approve', 'admin')).statusCode).toBe(400);
    const approved = await Promise.all([decide(id, 'approve', 'trusted'), decide(id, 'approve', 'trusted')]);
    expect(approved.map(result => result.statusCode).sort()).toEqual([204, 409]);
    expect((await decide(id, 'decline')).statusCode).toBe(409);
    expect((await login(username, other)).statusCode).toBe(401);
    expect((await login(username)).json().user).toMatchObject({ role: 'requester', canAccessSourceFiles: true });
    expect((await directory()).users.find(row => row.username === username)).toEqual({
      id: expect.any(String), username, access: 'trusted', disabled: false,
    });
  });

  it('rejects non-operators and sessions revoked between the role check and the decision', async () => {
    const username = name('waiting');
    await signup(username);
    const { id } = (await directory()).pending.find(row => row.username === username)!;
    for (const access of ['anonymous', 'requester', 'trusted']) {
      let session = '';
      if (access !== 'anonymous') {
        await provision(name(access), 'requester', ...(access === 'trusted' ? ['--trusted'] : []));
        session = String((await login(name(access), other)).headers['set-cookie']).split(';')[0];
      }
      const status = session ? 403 : 401;
      expect((await server.inject({ url: '/accounts', headers: { cookie: session } })).statusCode).toBe(status);
      expect((await post('/accounts/invite', { username, access: 'operator' }, session)).statusCode).toBe(status);
      for (const action of ['approve', 'decline', 'revoke']) {
        expect((await post(`/accounts/${id}/${action}`, action === 'approve' ? { access: 'operator' } : {}, session))
          .statusCode).toBe(status);
      }
    }
    await provision(name('revoked'), 'operator');
    const session = String((await login(name('revoked'), other)).headers['set-cookie']).split(';')[0];
    const revoked = await server.inject({
      method: 'POST', url: `/accounts/${id}/approve`, payload: { access: 'operator' },
      headers: { cookie: session, 'x-test-revoke': 'true' },
    });
    expect(revoked.statusCode).toBe(401);
    expect((await decide(id, 'decline')).statusCode).toBe(204);
    await signup(username);
    expect((await decide(id, 'approve', 'operator')).statusCode).toBe(409);
    expect((await login(username)).statusCode).toBe(401);
  });

  it('returns a setup token only once, grants the invited access on one claim and requires sign-in', async () => {
    const username = name('invited');
    const invitation = await invite(username, 'operator');
    expect(invitation.statusCode).toBe(201);
    expect(invitation.headers['cache-control']).toContain('no-store');
    const { token, expiresAt } = invitation.json();
    const { rows: [stored] } = await pool.query(
      `SELECT token_hash, password_hash, extract(epoch FROM expires_at - created_at)::int AS lifetime
         FROM pending_accounts WHERE username=$1`,
      [username],
    );
    expect(stored.token_hash).toBe(createHash('sha256').update(token).digest('hex'));
    expect(stored.password_hash).toBeNull();
    expect(stored.lifetime).toBe(86400);
    expect((await invite(username)).statusCode).toBe(409);
    expect((await signup(username)).statusCode).toBe(202);
    const { invitations, users, pending } = await directory();
    expect(users.some(row => row.username === username)).toBe(false);
    expect(pending.some(row => row.username === username)).toBe(false);
    const entry = invitations.find(row => row.username === username)!;
    expect(entry).toEqual({ id: expect.any(String), username, access: 'operator', expiresAt });
    expect((await decide(entry.id, 'approve', 'operator')).statusCode).toBe(409);
    expect((await decide(entry.id, 'decline')).statusCode).toBe(409);
    expect((await setup(token, 'short')).statusCode).toBe(400);
    const attempts = await Promise.all([setup(token), setup(token)]);
    expect(attempts.map(result => result.statusCode).sort()).toEqual([201, 400]);
    const success = attempts.find(result => result.statusCode === 201)!;
    expect(success.json()).toEqual({ username });
    expect(success.headers['set-cookie']).toBeUndefined();
    expect((await setup(token, other)).statusCode).toBe(400);
    expect((await login(username)).json().user).toMatchObject({ role: 'operator', canAccessSourceFiles: true });
    expect((await decide(entry.id, 'revoke')).statusCode).toBe(409);
  });

  it('rejects revoked and expired tokens, even when the name is reused', async () => {
    const username = name('expired');
    const first = (await invite(username, 'operator')).json();
    const { id } = (await directory()).invitations.find(row => row.username === username)!;
    expect((await decide(id, 'revoke')).statusCode).toBe(204);
    const second = (await invite(username, 'trusted')).json();
    await pool.query('UPDATE pending_accounts SET expires_at=now() WHERE username=$1', [username]);
    expect((await directory()).invitations.some(row => row.username === username)).toBe(false);
    const expired = await setup(second.token);
    expect(expired.statusCode).toBe(400);
    const third = (await invite(username)).json();
    expect((await setup(first.token)).body).toBe(expired.body);
    expect((await setup(second.token)).body).toBe(expired.body);
    expect((await setup(third.token)).statusCode).toBe(201);
    expect((await login(username)).json().user).toMatchObject({ role: 'requester', canAccessSourceFiles: false });
  });

  it('requires a recent operator sign-in to grant access, not just a valid session or a recent poll', async () => {
    const session = await login(owner, other);
    const stale = String(session.headers['set-cookie']).split(';')[0];
    await pool.query("UPDATE sessions SET created_at=now()-interval '1 hour' WHERE token_hash=$1",
      [createHash('sha256').update(stale.slice(stale.indexOf('=') + 1)).digest('hex')]);
    expect((await server.inject({ url: '/accounts', headers: { cookie: stale } })).statusCode).toBe(200);
    const user = name('recent');
    await signup(user);
    const { id } = (await directory()).pending.find(row => row.username === user)!;
    for (const response of [
      await post(`/accounts/${id}/approve`, { access: 'operator' }, stale),
      await post('/accounts/invite', { username: name('stale'), access: 'operator' }, stale),
    ]) {
      expect(response.statusCode).toBe(403);
      expect(response.json().code).toBe('reauthenticate');
    }
    expect((await directory()).pending.some(row => row.id === id)).toBe(true);
    expect((await decide(id, 'decline')).statusCode).toBe(204);
  });

  it('lets CLI recovery supersede signup and invitation without leaving a usable decision or link', async () => {
    const username = name('recovery');
    await signup(username);
    const { id } = (await directory()).pending.find(row => row.username === username)!;
    await provision(username, 'operator');
    expect((await decide(id, 'approve', 'requester')).statusCode).toBe(409);
    expect((await login(username)).statusCode).toBe(401);
    expect((await login(username, other)).json().user.role).toBe('operator');
    const invited = name('disabled');
    const { token } = (await invite(invited, 'operator')).json();
    await provision(invited, 'requester');
    await provision('disable', invited);
    expect((await setup(token)).statusCode).toBe(400);
    expect((await signup(invited)).statusCode).toBe(202);
    expect((await invite(invited)).statusCode).toBe(409);
    const result = await directory();
    expect(result.users.find(row => row.username === invited)).toMatchObject({ disabled: true, access: 'requester' });
    expect(result.pending.some(row => row.username === invited)).toBe(false);
  });

  it('applies strict input and separate public rate limits without exposing credentials', async () => {
    const username = name('invalid');
    for (const payload of [{ username, password, access: 'operator' }, { username: '1bad', password },
      { username, password: 'é'.repeat(513) }, { username, password: 123456789012 }]) {
      const response = await post('/auth/signup', payload);
      expect(response.statusCode).toBe(400);
      expect(response.json()).toEqual({ error: expect.any(String) });
      expect(response.body).not.toContain(password);
    }
    for (const route of ['/auth/signup', '/auth/setup']) {
      expect((await post(route, { password: 'x'.repeat(8193) })).statusCode).toBe(413);
      for (let index = 0; index < 10; index++) expect((await post(route, {}, '', 'same-address')).statusCode).toBe(400);
      const limited = await post(route, {}, '', 'same-address');
      expect(limited.statusCode).toBe(429);
      expect(limited.headers['retry-after']).toBeDefined();
    }
    const signIn = (value: string) => post('/auth/login', { username: owner, password: value }, '', 'same-address');
    // Successful login still resets only the sign-in counter.
    for (let index = 0; index < 9; index++) expect((await signIn('é'.repeat(513))).statusCode).toBe(401);
    expect((await signIn(other)).statusCode).toBe(200);
    for (let index = 0; index < 10; index++) expect((await signIn('é'.repeat(513))).statusCode).toBe(401);
    expect((await signIn(other)).statusCode).toBe(429);
    expect((await post('/auth/signup', {}, '', 'same-address')).statusCode).toBe(429);
  });
});
