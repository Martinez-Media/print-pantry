import { randomUUID } from 'node:crypto';
import { createPool, runMigrations } from '@print-pantry/db';
import Fastify from 'fastify';
import { expect, it } from 'vitest';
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
    const guest = await signIn(restricted);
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
