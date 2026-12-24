import { readFile } from 'node:fs/promises';
import { expect, expectTypeOf, it, vi } from 'vitest';
import type { LibraryAdoptionCommand, LibraryAdoptionIntent, LibraryAdoptionRun, LibraryAdoptionState } from '@print-pantry/contracts';
import { runLibraryCli } from './library-cli.js';

const id = '12345678-1234-4234-8234-123456789abc';
const fingerprint = 'a'.repeat(64);
const run: LibraryAdoptionRun = {
  id, state: 'awaiting_activation', resumeState: null, revision: 7, fingerprint,
  legacyRoot: '/synthetic/source', managedRoot: '/synthetic/destination', additionalBytes: '9007199254740993',
  availableBytes: '9223372036854775807', total: 1, lastError: null, createdAt: '2026-10-20T00:00:00Z', updatedAt: '2026-10-20T00:00:00Z',
  counts: { pending: 0, ready: 0, blocked: 0, copying: 0, copied: 1, activated: 0, failed: 0, restored: 0, canceled: 0 },
};
const credentials = ['--username', 'synthetic-operator', '--password-stdin'];
function transport(result = run) {
  return vi.fn<typeof fetch>(async (input) => {
    const url = String(input);
    if (url.endsWith('/auth/login')) return new Response(JSON.stringify({ user: { id: 'synthetic-user', username: 'synthetic-operator', role: 'operator' } }),
      { headers: { 'set-cookie': 'pantry_session=synthetic-session; Path=/; HttpOnly' } });
    if (url.endsWith('/auth/logout')) return new Response(null, { status: 204 });
    return new Response(JSON.stringify(result));
  });
}
it('excludes incomplete adoption approvals and retries from typed clients', () => {
  expectTypeOf<{ action: 'approve_copy'; expectedRevision: number; expectedFingerprint: string; confirmRetainedCopies: true }>()
    .not.toExtend<LibraryAdoptionCommand>();
  expectTypeOf<{ action: 'activate'; expectedRevision: number; confirmActivation: true }>().not.toExtend<LibraryAdoptionCommand>();
  expectTypeOf<{ action: 'cancel'; expectedRevision: number; confirmCancellation: false }>().not.toExtend<LibraryAdoptionCommand>();
  expectTypeOf<{ action: 'retry'; expectedRevision: number }>().not.toExtend<LibraryAdoptionCommand>();
});
it('prints help without reading credentials or contacting a server', async () => {
  const fetcher = vi.fn<typeof fetch>(); const password = vi.fn(); const out = vi.fn();
  expect(await runLibraryCli(['--help'], { fetch: fetcher, password, out })).toBe(0);
  expect(out.mock.calls[0][0]).toContain('does NOT activate');
  expect(password).not.toHaveBeenCalled();
  expect(fetcher).not.toHaveBeenCalled();
});
it.each(['succeeded', 'partial', 'failed'])('explicitly indexes a legacy migration source and reports %s without copying', async (state) => {
  const original = transport();
  const fetcher = vi.fn<typeof fetch>(async (url, init) => {
    if (String(url).endsWith('/library/legacy-scan')) return new Response(JSON.stringify({ scan: {
      state: init?.method === 'POST' ? 'running' : state, lastError: state === 'failed' ? 'Migration lock is held' : null,
    } }));
    return original(url, init);
  });
  const out = vi.fn();
  expect(await runLibraryCli(['index', ...credentials, '--wait', '--json'], {
    fetch: fetcher, password: async () => 'Synthetic password', sleep: async () => {}, out,
  })).toBe(state === 'succeeded' ? 0 : 2);
  expect(JSON.parse(out.mock.calls[0][0]).scan.state).toBe(state);
  expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'POST').map(([url]) => String(url)))
    .toEqual(['http://127.0.0.1:3000/auth/login', 'http://127.0.0.1:3000/library/legacy-scan', 'http://127.0.0.1:3000/auth/logout']);
});
it.each([
  ['copy', id], ['activate', id], ['cancel', id], ['restore', id], ['retry', id],
  ['copy', id, '--fingerprint', fingerprint, '--confirm-retained-copies'],
  ['copy', id, '--fingerprint', fingerprint, '--acknowledge-warnings'],
  ['copy', id, '--confirm-retained-copies', '--acknowledge-warnings'],
  ['activate', id, '--fingerprint', fingerprint, '--confirm-retained-copies', '--acknowledge-warnings'],
  ['activate', id, '--confirm-activation', '--fingerprint', 'invalid'],
  ['retry', id, '--stage', 'planning'],
  ['status', 'not-a-uuid'], ['unknown'], ['plan', id],
  ['status', id, '--url', 'http://example.test'], ['status', id, '--url', 'https://user:password@example.test'],
  ['status', id, '--revision', '9007199254740993'],
])('rejects invalid/unsafe or unapproved arguments before reading credentials: %j', async (...args) => {
  const fetcher = vi.fn<typeof fetch>(); const password = vi.fn(); const err = vi.fn();
  expect(await runLibraryCli([...args, ...credentials], { fetch: fetcher, password, err })).toBe(1);
  expect(err).toHaveBeenCalled();
  expect(password).not.toHaveBeenCalled();
  expect(fetcher).not.toHaveBeenCalled();
});
it('uses the API base path, same-origin session authentication, and machine-readable exact byte values', async () => {
  const fetcher = transport(); const out = vi.fn(); const err = vi.fn();
  expect(await runLibraryCli(['status', id, ...credentials, '--url', 'https://pantry.example/api', '--json'],
    { fetch: fetcher, password: async () => 'Synthetic password input', out, err })).toBe(0);
  expect(JSON.parse(out.mock.calls[0][0])).toMatchObject({ additionalBytes: '9007199254740993', revision: 7 });
  expect(fetcher.mock.calls[0][0]).toBe('https://pantry.example/api/auth/login');
  expect(fetcher.mock.calls[1][1]).toMatchObject({ redirect: 'error', headers: { origin: 'https://pantry.example', cookie: 'pantry_session=synthetic-session' } });
  expect(fetcher.mock.calls.at(-1)![0]).toBe('https://pantry.example/api/auth/logout');
  expect(out.mock.calls.flat().join('')).not.toContain('Synthetic password input');
  expect(err).not.toHaveBeenCalled();
});
it('submits copy only with its fingerprint/retention flags and never sends an activation command', async () => {
  const fetcher = transport(); const out = vi.fn();
  expect(await runLibraryCli(['copy', id, ...credentials, '--fingerprint', fingerprint, '--confirm-retained-copies', '--acknowledge-warnings'],
    { fetch: fetcher, password: async () => 'Synthetic password input', out })).toBe(0);
  const body = JSON.parse(fetcher.mock.calls.find(([path]) => String(path).endsWith('/commands'))![1]!.body as string);
  expect(body).toEqual({ action: 'approve_copy', expectedRevision: 7, expectedFingerprint: fingerprint, confirmRetainedCopies: true, acknowledgeWarnings: true });
  expect(fetcher.mock.calls.filter(([path]) => String(path).endsWith('/commands'))).toHaveLength(1);
});
it('keeps the reviewed fingerprint and pinned revision instead of approving a refreshed run', async () => {
  const fetcher = transport({ ...run, fingerprint: 'b'.repeat(64) });
  expect(await runLibraryCli(['activate', id, ...credentials, '--fingerprint', fingerprint, '--revision', '0', '--confirm-activation'],
    { fetch: fetcher, password: async () => 'Synthetic password', out: vi.fn() })).toBe(0);
  const commands = fetcher.mock.calls.filter(([path]) => String(path).endsWith('/commands'));
  expect(commands.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
    { action: 'activate', expectedRevision: 0, expectedFingerprint: fingerprint, confirmActivation: true },
  ]);
});
it('runs the documented adoption examples against the intended endpoints and waits only for the requested stage', async () => {
  const guide = await readFile(new URL('../../../docs/import-queue.md', import.meta.url), 'utf8');
  const block = [...guide.matchAll(/^```text\r?\n([\s\S]*?)^```/gm)].find(match => match[1].includes('RUN_ID'));
  const examples = block?.[1].trim().split(/\r?\n/).map(line => line.trim().split(/\s+/)) ?? [];
  const cases: Record<string, { body?: LibraryAdoptionIntent; working?: LibraryAdoptionState; end: LibraryAdoptionState }> = {
    status: { end: 'partial' },
    items: { end: 'partial' },
    copy: { body: { action: 'approve_copy', expectedFingerprint: fingerprint, confirmRetainedCopies: true, acknowledgeWarnings: true },
      working: 'copying', end: 'awaiting_activation' },
    activate: { body: { action: 'activate', expectedFingerprint: fingerprint, confirmActivation: true }, working: 'activating', end: 'completed' },
    pause: { body: { action: 'pause' }, end: 'paused' },
    resume: { body: { action: 'resume' }, working: 'copying', end: 'awaiting_activation' },
    retry: { body: { action: 'retry', stage: 'copy' }, working: 'copying', end: 'awaiting_activation' },
    cancel: { body: { action: 'cancel', confirmCancellation: true }, working: 'canceling', end: 'canceled' },
    restore: { body: { action: 'restore', confirmRestoration: true }, working: 'restoring', end: 'restored' },
  };
  expect(examples.map(([command]) => command).sort()).toEqual(Object.keys(cases).sort());
  const path = `/library/adoptions/${id}`;
  for (const example of examples) {
    const command = example[0];
    const { body, working, end } = cases[command];
    const args = example.map(arg => arg === 'RUN_ID' ? id : arg === 'PLAN_FINGERPRINT' ? fingerprint : arg);
    const auth = transport();
    const calls: [string, string, unknown][] = [];
    const fetcher: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname.startsWith('/auth/')) return auth(input, init);
      calls.push([init?.method ?? 'GET', url.pathname + url.search, init?.body ? JSON.parse(String(init.body)) : null]);
      if (command === 'items') return Response.json({ items: [], nextCursor: null });
      if (body && calls.length === 1) return Response.json(run);
      return Response.json({ ...run, state: init?.method === 'POST' && working ? working : end });
    };
    const exit = await runLibraryCli([...args, ...credentials, '--json'], {
      fetch: fetcher, password: async () => 'Synthetic password', out: vi.fn(), sleep: async () => {},
    });
    expect(exit, command).toBe(command === 'cancel' ? 2 : 0);
    expect(calls, command).toEqual([
      ['GET', command === 'items' ? `${path}/items?status=blocked` : path, null],
      ...(body ? [['POST', `${path}/commands`, { ...body, expectedRevision: run.revision }]] : []),
      ...(working ? [['GET', path, null]] : []),
    ]);
  }
});
it('wait reports partial/blocked outcomes with exit code 2 rather than claiming successful migration', async () => {
  const partial = { ...run, state: 'partial' as const, counts: { ...run.counts, blocked: 1 } };
  const out = vi.fn();
  expect(await runLibraryCli(['wait', id, ...credentials, '--json'], { fetch: transport(partial), password: async () => 'Synthetic password input', out })).toBe(2);
  expect(JSON.parse(out.mock.calls[0][0]).state).toBe('partial');
});
it('surfaces API failures and refuses redirected requests without exposing the supplied password', async () => {
  const fetcher = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ error: 'Synthetic authentication failure' }), { status: 401 }));
  const out = vi.fn(); const err = vi.fn();
  expect(await runLibraryCli(['status', id, ...credentials], { fetch: fetcher, password: async () => 'Do not log synthetic input', out, err })).toBe(1);
  expect(err.mock.calls[0][0]).toBe('Synthetic authentication failure');
  expect(out).not.toHaveBeenCalled();
  expect(fetcher.mock.calls[0][1]?.redirect).toBe('error');
});
