import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, expectTypeOf, it, vi } from 'vitest';
import type { ImportDecision, ImportMatch, ImportRequest } from '@print-pantry/contracts';
import { ImportQueue } from './ImportQueue.js';

const source = {
  url: 'https://makerworld.com/en/models/123?profile=456',
  canonicalUrl: 'https://makerworld.com/en/models/123',
  key: 'makerworld:123',
  provider: 'makerworld' as const,
  modelId: '123',
  profileId: '456',
};
const user = { id: 'user-1', username: 'maker', role: 'requester' as const };
const initial: ImportRequest = {
  id: 'import-1',
  source,
  title: 'Desk tray',
  status: 'submitted',
  revision: 1,
  membershipVersion: 'a'.repeat(64),
  projectId: null,
  createdAt: '2026-10-01T10:00:00.000Z',
  updatedAt: '2026-10-01T10:00:00.000Z',
  submissions: [{
    id: 'submission-1', requester: user, sourceUrl: source.url, title: 'Desk tray',
    notes: 'Please use the small profile.', createdAt: '2026-10-01T10:00:00.000Z',
  }],
  history: [{ id: 'event-1', actor: user, status: 'submitted', note: null, createdAt: '2026-10-01T10:00:00.000Z' }],
};
const joined: ImportRequest = {
  ...initial, membershipVersion: 'b'.repeat(64),
  submissions: [...initial.submissions, {
    ...initial.submissions[0], id: 'submission-2', requester: { ...user, id: 'user-2', username: 'follower' },
  }],
};

function response(body: unknown, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as Response;
}

function setup(options: {
  operator?: boolean;
  match?: Partial<ImportMatch>;
  failSubmit?: boolean;
  conflict?: boolean;
  membershipConflict?: boolean;
  swatchConflict?: boolean;
  total?: number;
  failList?: boolean;
  items?: ImportRequest[];
} = {}) {
  let current = structuredClone(initial);
  let failed = false;
  const calls: Array<{ path: string; method: string; body?: Record<string, unknown> }> = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    const method = init?.method || 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined;
    calls.push({ path, method, body });
    if (path === '/api/print-settings') return response({revision: 1, swatches: options.swatchConflict ? [{
      id: 'swatch', version: failed ? 'new' : 'old', material: 'PLA', color: failed ? 'Green' : 'Blue', available: true,
    }] : [], printers: []});
    if (path.startsWith('/api/imports?')) {
      if (options.failList && !failed) { failed = true; return response({ error: 'Import service unavailable' }, 503); }
      const page = Number(new URL(path, 'http://localhost').searchParams.get('page'));
      return response({ items: options.items ?? [current], page, pageSize: 12, total: options.total ?? 1 });
    }
    if (path === '/api/imports/check') return response({ source, projects: [], pending: null, ...options.match });
    if (path === '/api/imports/local') {
      current = { ...current, title: String(body?.title), status: 'awaiting_files',
        source: { ...source, provider: 'local', url: '', canonicalUrl: '', key: 'local:1' }, submissions: [] };
      return response({ request: current, joined: false, submissionId: 'local-submission' }, 201);
    }
    if (path === '/api/imports' && method === 'POST') {
      if (options.failSubmit && !failed) { failed = true; throw new TypeError('Network unavailable'); }
      if (options.swatchConflict && !failed) { failed = true; return response({ error: 'Swatch changed' }, 409); }
      return response({ request: current, joined: Boolean(options.match?.pending), submissionId: 'exact-submission' }, 201);
    }
    if (path === '/api/imports/import-1' && method === 'PATCH') {
      if (options.membershipConflict && !failed) {
        failed = true;
        current = joined;
        return response({ error: 'Import submissions changed' }, 409);
      }
      if (options.conflict && !failed) {
        failed = true;
        current = { ...current, revision: 2, status: 'awaiting_files' };
        return response({ error: 'Revision conflict' }, 409);
      }
      current = {
        ...current,
        status: body?.action === 'accept' ? 'awaiting_files' : body?.action === 'decline' ? 'declined' : 'canceled',
        revision: current.revision + 1,
      };
      return response({ request: current });
    }
    if (path === '/api/imports/import-1') return response({ request: current });
    if (path.startsWith('/api/imports/import-1/')) {
      const intake = { configured: true, prepared: !path.endsWith('/intake'), uploads: [], plan: null };
      if (path.includes('/files?')) current.revision++;
      if (path.endsWith('/plan')) {
        current = { ...current, status: 'ready_for_review', revision: current.revision + 1 };
        return response({ revision: current.revision, intake: { ...intake, plan: {
          metadata: body?.metadata, files: [], warnings: [], duplicates: [],
        } } });
      }
      return response({ revision: current.revision, intake });
    }
    throw new Error(`Unexpected request: ${method} ${path}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  render(<MemoryRouter initialEntries={['/imports']}><ImportQueue user={{ ...user, role: options.operator ? 'operator' : 'requester' }} /></MemoryRouter>);
  return { calls, fetchMock };
}

async function checkSource() {
  fireEvent.change(screen.getByLabelText(/^Source URL/), { target: { value: source.url } });
  fireEvent.click(screen.getByRole('button', { name: 'Check source' }));
  await screen.findByRole('heading', { name: 'Source checked' });
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('checks explicitly, then submits a source and optional details without uploading', async () => {
  const { calls } = setup({ items: [] });
  await screen.findByText('No links yet. Add a model link above to get started.');
  expect(screen.getByLabelText('Request a print')).toHaveProperty('checked', true);
  fireEvent.change(screen.getByLabelText('Title (optional)'), { target: { value: 'A new tray' } });
  fireEvent.change(screen.getByLabelText('Notes (optional)'), { target: { value: 'Small profile please' } });
  await checkSource();
  expect(calls.filter((call) => call.path === '/api/imports').length).toBe(0);
  expect(screen.getByText(/Model ID: 123/).textContent).toContain('Profile ID: 456');
  fireEvent.click(screen.getByRole('button', { name: 'Submit print request' }));
  await screen.findByText(/Print requested. An operator/);
  expect(screen.getByRole('link', { name: 'Track your print' }).getAttribute('href')).toBe('/requests#submission-exact-submission');
  const submit = calls.find((call) => call.path === '/api/imports')!;
  expect(submit.body).toMatchObject({ url: source.url, intent: 'print', print: { quantity: 1, preference: { kind: 'operator' } }, title: 'A new tray', notes: 'Small profile please' });
  expect(submit.body?.submissionKey).toMatch(/^[0-9a-f-]{36}$/i);
  expect(calls.every((call) => !call.path.includes('upload'))).toBe(true);
});

it('links an operator to the new submission before publication', async () => {
  setup({ operator: true });
  fireEvent.click(screen.getByLabelText('Request a print'));
  await checkSource();
  fireEvent.click(screen.getByRole('button', { name: 'Submit print request' }));
  await screen.findByText(/Publish the model before choosing print files/);
  expect(screen.getByRole('link', { name: 'Track your print' }).getAttribute('href')).toBe('/queue#submission-exact-submission');
});

it('submits a save-only link without converting prior material choices into a print', async () => {
  const { calls } = setup({ items: [] });
  fireEvent.click(screen.getByLabelText('Suggest a model only'));
  expect(screen.getByText(/No print will be requested/)).toBeTruthy();
  await checkSource();
  fireEvent.click(screen.getByRole('button', { name: 'Suggest for the library' }));
  await screen.findByText('Link saved for review.');
  expect(screen.queryByRole('link', { name: 'Track your print' })).toBeNull();
  const payload = calls.find(c => c.path === '/api/imports')?.body;
  expect(payload?.intent).toBe('save');
  expect(payload).not.toHaveProperty('print');
});

it.each(['legacy', 'managed'] as const)('requires explicit duplicate override for %s storage without linking migration-only projects', async (storageKind) => {
  const { calls } = setup({
    items: [],
    match: { projects: [{ id: '9007199254740993', name: 'Library tray', available: false, storageKind }], pending: { id: 'import-1', status: 'awaiting_files' } },
  });
  await checkSource();
  if (storageKind === 'legacy') {
    expect(screen.queryByRole('link', { name: 'View Library tray' })).toBeNull();
    expect(screen.getByText(/Library tray.*migration required/)).toBeTruthy();
  } else expect(screen.getByRole('link', { name: 'View Library tray' }).getAttribute('href')).toBe('/projects/9007199254740993');
  expect(screen.getByText(/Submitting will join that shared import/)).toBeTruthy();
  expect((screen.getByRole('button', { name: 'Join and request a print' }) as HTMLButtonElement).disabled).toBe(true);
  expect(calls.filter((call) => call.path === '/api/imports')).toHaveLength(0);
  fireEvent.click(screen.getByRole('checkbox', { name: /Submit anyway/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Join and request a print' }));
  await screen.findByText(/Print requested. An operator/);
});

it('preserves the submission key for a network retry and changes it for changed payloads', async () => {
  const { calls, fetchMock } = setup({ failSubmit: true, items: [] });
  await checkSource();
  let resolve!: (value: Response) => void;
  fetchMock.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  fireEvent.blur(screen.getByLabelText('Source URL'));
  fireEvent.click(screen.getByRole('button', { name: 'Submit print request' }));
  await screen.findByText('Network unavailable');
  await act(async () => resolve(response({ title: 'Late model title' })));
  expect(screen.getByLabelText('Title (optional)')).toHaveProperty('value', '');
  const first = calls.find((call) => call.path === '/api/imports')!.body!.submissionKey;
  fireEvent.click(screen.getByRole('button', { name: 'Submit print request' }));
  await screen.findByText(/Print requested. An operator/);
  expect(calls.filter((call) => call.path === '/api/imports').map((call) => call.body!.submissionKey)).toEqual([first, first]);
  await checkSource();
  fireEvent.change(screen.getByLabelText('Notes (optional)'), { target: { value: 'A different request' } });
  fireEvent.click(screen.getByRole('button', { name: 'Submit print request' }));
  await waitFor(() => expect(calls.filter((call) => call.path === '/api/imports')).toHaveLength(3));
  expect(calls.filter((call) => call.path === '/api/imports')[2].body!.submissionKey).not.toBe(first);
});

it('invalidates a source check when its URL changes', async () => {
  const { calls } = setup({ items: [] });
  await checkSource();
  fireEvent.change(screen.getByLabelText('Source URL'), { target: { value: 'https://example.test/other' } });
  expect(screen.queryByRole('button', { name: 'Submit print request' })).toBeNull();
  expect(calls.filter((call) => call.path === '/api/imports/check')).toHaveLength(1);
});

it('refreshes the palette after a conflict and requires reselecting a changed swatch', async () => {
  const { calls } = setup({ swatchConflict: true, items: [] });
  fireEvent.click(await screen.findByLabelText('PLA · Blue'));
  await checkSource();
  const submit = screen.getByRole('button', { name: 'Submit print request' });
  fireEvent.click(submit);
  const green = await screen.findByLabelText('PLA · Green');
  expect(green).toHaveProperty('checked', false);
  fireEvent.click(submit);
  expect(calls.filter(c => c.path === '/api/imports')).toHaveLength(1);
  fireEvent.click(green);
  fireEvent.click(submit);
  await screen.findByText(/Print requested. An operator/);
  expect(calls.filter(c => c.path === '/api/imports').map(c => c.body)).toMatchObject([
    { print: { preference: { swatchId: 'swatch', swatchVersion: 'old' } } },
    { print: { preference: { swatchId: 'swatch', swatchVersion: 'new' } } },
  ]);
});

it('shows requester submissions and source links but no operator controls', async () => {
  setup();
  const card = await screen.findByRole('article', { name: 'Desk tray' });
  expect(within(card).queryByRole('button', { name: /Accept/ })).toBeNull();
  expect(within(card).queryByRole('button', { name: /Cancel/ })).toBeNull();
  fireEvent.click(within(card).getByText('Your submissions and import history'));
  expect(within(card).getByText('Please use the small profile.')).toBeTruthy();
  for (const link of within(card).getAllByRole('link', { name: /Open website/ })) {
    expect(link.getAttribute('href')).toBe(source.url);
    expect(link.getAttribute('rel')).toBe('noreferrer');
    expect(link.getAttribute('target')).toBe('_blank');
  }
});

it('opens a focused file picker on acceptance and prepares and uploads only after Review files', async () => {
  const { calls } = setup({ operator: true });
  fireEvent.click(await screen.findByRole('button', { name: 'Accept and add files' }));
  const card = within(await screen.findByRole('article', { name: 'Desk tray' }));
  const picker = await card.findByLabelText('Files or ZIP archives');
  expect(document.activeElement).toBe(picker);
  fireEvent.change(picker, { target: { files: [new File(['mesh'], 'file.stl')] } });
  expect(calls.some(call => call.path.endsWith('/prepare'))).toBe(false);
  expect(calls.find((call) => call.method === 'PATCH')?.body).toEqual({ action: 'accept', expectedRevision: 1 });
  fireEvent.click(card.getByRole('button', { name: 'Review files' }));
  await card.findByRole('button', { name: 'Publish to library' });
  expect(calls.filter(c => c.method === 'POST').map(c => c.path.split('?')[0])).toEqual([
    '/api/imports/import-1/prepare', '/api/imports/import-1/files', '/api/imports/import-1/plan',
  ]);
  expect(calls.find(c => c.path.endsWith('/plan'))?.body).toMatchObject({ metadata: { name: 'Desk tray' }, expectedRevision: 3 });
});

it('uses a file title without submitting or looking up an empty URL', async () => {
  const { calls, fetchMock } = setup({ operator: true });
  fireEvent.change(screen.getByLabelText('Files or ZIP archives'), { target: { files: [new File(['mesh'], 'Desk_tray.stl')] } });
  expect(screen.getByText('Suggested from the filename')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Review files' }));
  await screen.findByRole('button', { name: 'Publish to library' });
  expect(calls.find(c => c.path === '/api/imports/local')?.body).toEqual({ title: 'Desk tray', submissionKey: expect.any(String) });
  const headers = fetchMock.mock.calls.find(([path]) => path === '/api/imports/local')?.[1]?.headers;
  expect(new Headers(headers).get('X-Expected-Operator')).toBe(user.id);
  expect(calls.some(c => ['/api/imports', '/api/imports/check', '/api/imports/title'].includes(c.path))).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: 'Back to links' }));
  await screen.findByText('Local files');
  expect(screen.queryByRole('link', { name: /Open website/ })).toBeNull();
});

it('distinguishes a slug suggestion from a public page title', async () => {
  const { fetchMock } = setup();
  await screen.findByRole('article');
  const url = screen.getByLabelText('Source URL');
  fireEvent.change(url, { target: { value: 'https://makerworld.com/en/models/123-desk-tray' } });
  expect(screen.getByText('Suggested from the link')).toBeTruthy();
  fetchMock.mockResolvedValueOnce(response({ title: 'Studio tray' }));
  fireEvent.blur(url);
  await screen.findByText('Title from the public model page');
  expect(screen.getByLabelText('Title (optional)')).toHaveProperty('value', 'Studio tray');
});

it('hands off an imported model with print requests beyond the first page', async () => {
  setup({ operator: true, items: [{ ...initial, status: 'imported', pendingPrintCount: 3, nextSubmissions: 'more' }] });
  await screen.findByText('3 print requests awaiting file selection');
  expect(screen.getByRole('link', { name: 'Choose print files' }).getAttribute('href')).toBe('/queue#import-import-1');
  expect(screen.queryByText('Imported')).toBeNull();
});

it('does not count withdrawn or converted submissions as waiting prints', async () => {
  const print = { quantity: 2, preference: { kind: 'operator' as const }, swatch: null };
  setup({ items: [{ ...joined, status: 'imported', submissions: [
    { ...joined.submissions[0], print, withdrawnAt: '2026-10-01T10:00:00Z' },
    { ...joined.submissions[1], print, printRequestId: 'job' },
  ] }] });
  await screen.findByText(/Withdrawn/);
  expect(screen.queryByText(/awaiting file selection/)).toBeNull();
  expect(screen.getAllByRole('link', { name: /Track print/ }).map(link => link.getAttribute('href')))
    .toEqual(['/requests#submission-submission-1', '/requests#submission-submission-2']);
});

it('withholds shared decisions until the operator can see everyone on the last page', async () => {
  const { fetchMock } = setup({ operator: true, items: [{ ...initial, membershipVersion: undefined, nextSubmissions: 'more' }] });
  const decline = await screen.findByRole('button', { name: 'Decline import' });
  expect(decline.hasAttribute('disabled')).toBe(true);
  expect(screen.getByRole('button', { name: 'Cancel import for everyone' }).hasAttribute('disabled')).toBe(true);
  fireEvent.click(screen.getByText('Household submissions and history'));
  fetchMock.mockResolvedValueOnce(response({ request: { ...joined, submissions: joined.submissions.slice(1) } }));
  fireEvent.click(screen.getByRole('button', { name: 'Load more submissions' }));
  await screen.findByText('follower');
  fireEvent.change(screen.getByLabelText(/Decision note/), { target: { value: 'Unable to print' } });
  fireEvent.click(decline);
  const confirmation = screen.getByRole('group', { name: 'Confirm shared decision' });
  expect(confirmation.textContent).toContain('maker, follower');
});

it('requires both membership and a note for typed shared decisions', () => {
  expectTypeOf<{ action: 'decline'; expectedRevision: number; note: string }>().not.toExtend<ImportDecision>();
  expectTypeOf<{ action: 'cancel'; expectedRevision: number; expectedMembershipVersion: string }>().not.toExtend<ImportDecision>();
});

it('rechecks the current note when confirming a shared decision', async () => {
  const { calls } = setup({ operator: true });
  const note = await screen.findByLabelText(/Decision note/);
  fireEvent.change(note, { target: { value: 'Initial reason' } });
  fireEvent.click(screen.getByRole('button', { name: 'Decline import' }));
  fireEvent.change(note, { target: { value: '   ' } });
  fireEvent.click(screen.getByRole('button', { name: 'Confirm decline' }));
  await screen.findByText('A note is required to decline or cancel an import.');
  expect(calls.some(call => call.method === 'PATCH')).toBe(false);
  fireEvent.change(note, { target: { value: '  Updated reason  ' } });
  fireEvent.click(screen.getByRole('button', { name: 'Confirm decline' }));
  await screen.findByText('Declined');
  expect(calls.find(call => call.method === 'PATCH')?.body).toEqual({
    action: 'decline', expectedRevision: 1, expectedMembershipVersion: initial.membershipVersion, note: 'Updated reason',
  });
});

it.each(['decline', 'cancel'] as const)('requires a note to %s a shared import', async (action) => {
  const { calls } = setup({ operator: true });
  const name = action === 'decline' ? 'Decline import' : 'Cancel import for everyone';
  fireEvent.click(await screen.findByRole('button', { name }));
  await screen.findByText('A note is required to decline or cancel an import.');
  expect(calls.some((call) => call.method === 'PATCH')).toBe(false);
  fireEvent.change(screen.getByLabelText('Decision note (required for decline or cancel)'), { target: { value: 'Not suitable for our printer' } });
  fireEvent.click(screen.getByRole('button', { name }));
  expect(calls.some(call => call.method === 'PATCH')).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: `Confirm ${action}` }));
  await screen.findByText(action === 'decline' ? 'Declined' : 'Canceled');
  expect(calls.find((call) => call.method === 'PATCH')?.body).toEqual({
    action, expectedRevision: 1, expectedMembershipVersion: initial.membershipVersion, note: 'Not suitable for our printer',
  });
});

it('invalidates a pending decision after a membership-only list refresh', async () => {
  const items = [initial];
  const { calls } = setup({ operator: true, items });
  fireEvent.change(await screen.findByLabelText(/Decision note/), { target: { value: 'Not suitable' } });
  fireEvent.click(screen.getByRole('button', { name: 'Cancel import for everyone' }));
  expect(screen.getByRole('button', { name: 'Confirm cancel' })).toBeTruthy();
  items[0] = joined;
  fireEvent.click(screen.getByRole('button', { name: 'Refresh imports' }));
  await screen.findByText(/Review the submissions before confirming again/);
  expect(screen.queryByRole('button', { name: 'Confirm cancel' })).toBeNull();
  expect(calls.some(c => c.method === 'PATCH')).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: 'Cancel import for everyone' }));
  expect(screen.getByRole('group', { name: 'Confirm shared decision' }).textContent).toContain('follower');
  fireEvent.click(screen.getByRole('button', { name: 'Confirm cancel' }));
  await waitFor(() => expect(calls.find(c => c.method === 'PATCH')?.body).toMatchObject({
    action: 'cancel', expectedRevision: 1, expectedMembershipVersion: joined.membershipVersion,
  }));
});

it('requires a fresh confirmation after a follower joins between review and decline', async () => {
  const { calls } = setup({ operator: true, membershipConflict: true });
  fireEvent.change(await screen.findByLabelText(/Decision note/), { target: { value: 'Not suitable' } });
  fireEvent.click(screen.getByRole('button', { name: 'Decline import' }));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm decline' }));
  await screen.findByText('follower');
  expect(screen.queryByRole('button', { name: 'Confirm decline' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Decline import' }));
  expect(calls.filter(c => c.method === 'PATCH')).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: 'Confirm decline' }));
  await screen.findByText('Declined');
  expect(calls.filter(c => c.method === 'PATCH').map(c => c.body?.expectedMembershipVersion))
    .toEqual([initial.membershipVersion, joined.membershipVersion]);
});

it('refreshes stale revisions, retains the warning, and uses the latest revision on retry', async () => {
  const { calls } = setup({ operator: true, conflict: true });
  fireEvent.click(await screen.findByRole('button', { name: 'Accept and add files' }));
  await screen.findByText('Awaiting files');
  await screen.findByText(/This import changed. Review the latest submissions/);
  expect(calls.some((call) => call.path === '/api/imports/import-1' && call.method === 'GET')).toBe(true);
  expect(screen.queryByRole('button', { name: 'Accept and add files' })).toBeNull();
  fireEvent.change(screen.getByLabelText('Decision note (required for decline or cancel)'), { target: { value: 'Cancel shared request' } });
  fireEvent.click(screen.getByRole('button', { name: 'Cancel import for everyone' }));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm cancel' }));
  await screen.findByText('Canceled');
  expect(calls.filter((call) => call.method === 'PATCH')[1].body?.expectedRevision).toBe(2);
});

it('paginates imports and can retry a failed list request', async () => {
  const { calls } = setup({ total: 13, failList: true });
  await screen.findByText('Import service unavailable');
  fireEvent.click(screen.getByRole('button', { name: 'Refresh imports' }));
  await screen.findByRole('article', { name: 'Desk tray' });
  fireEvent.click(screen.getByRole('button', { name: 'Next imports' }));
  await screen.findByText('Page 2');
  await waitFor(() => expect(calls.some((call) => call.path === '/api/imports?page=2&pageSize=12')).toBe(true));
  await waitFor(() => expect((screen.getByRole('button', { name: 'Next imports' }) as HTMLButtonElement).disabled).toBe(true));
  fireEvent.click(screen.getByRole('button', { name: 'Previous imports' }));
  await screen.findByText('Page 1');
});

it.each(['awaiting_files', 'ready_for_review', 'publishing', 'catalog_pending', 'imported'] as const)('exposes a lazy operator workspace for %s with appropriate decision controls', async (status) => {
  const { calls } = setup({ operator: true, items: [{ ...initial, status }] });
  await screen.findByRole('button', { name: 'Open import workspace' });
  expect(calls.some((call) => call.path.endsWith('/intake'))).toBe(false);
  const mutable = ['awaiting_files', 'ready_for_review'].includes(status);
  expect(Boolean(screen.queryByRole('button', { name: 'Decline import' }))).toBe(mutable);
  expect(Boolean(screen.queryByRole('button', { name: 'Cancel import for everyone' }))).toBe(mutable);
});

it('never exposes intake or decision controls to a requester viewing a review-ready import', async () => {
  const { calls } = setup({ items: [{ ...initial, status: 'ready_for_review' }] });
  await screen.findByText('Ready for review');
  expect(screen.queryByRole('button', { name: 'Open import workspace' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Decline import' })).toBeNull();
  expect(calls.some((call) => call.path.endsWith('/intake'))).toBe(false);
});
