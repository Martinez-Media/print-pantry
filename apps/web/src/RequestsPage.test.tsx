import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import type { PendingFulfillment, PrintRequestSummary, SessionUser } from '@print-pantry/contracts';
import { RequestsPage } from './RequestsPage.js';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const user: SessionUser = { id: 'me', username: 'Alex', role: 'requester', canAccessSourceFiles: false };
const operator: SessionUser = { ...user, id: 'operator', role: 'operator' };
const submissionId = '22222222-2222-2222-2222-222222222222';
const importId = '33333333-3333-3333-3333-333333333333';
const pending: PendingFulfillment = {
  id: submissionId, importId, requester: user, intent: 'print', projectId: 'tray', projectName: 'Tray',
  print: { quantity: 2, preference: { kind: 'special', description: 'Red' }, swatch: null },
  notes: null, title: null, sourceUrl: null, createdAt: '2026-12-21T10:00:00Z',
};
const job: PrintRequestSummary = {
  id: '11111111-1111-1111-1111-111111111111', submissionId, projectId: 'tray', projectName: 'Tray',
  requester: user, status: 'queued', activeAttemptId: null, quantity: 2, notes: null, material: 'PETG', color: 'Red',
  createdAt: '2026-12-22T10:00:00Z', updatedAt: '2026-12-23T10:00:00Z', selected: [], queuePosition: 1,
};
const work = { selectedNextId: null, requests: [job], pending: [], settings: { revision: 5, printers: [], swatches: [] } };
const mine = { pending: [], active: [], history: { items: [], total: 0, page: 1, pageSize: 20 } };

function open(route: string, account = user) {
  render(<MemoryRouter initialEntries={[route]}><RequestsPage user={account} /></MemoryRouter>);
}

it('keeps blocked prints in one reorderable queue, locks other actions, and discards locally', async () => {
  const blocked = { ...job, id: '44444444-4444-4444-4444-444444444444', queuePosition: 2,
    selected: [{ assetId: 'file', available: false, unavailableReason: 'version_missing' }] };
  const fetch = vi.fn(async (_url: string, init?: RequestInit) => init?.method === 'PUT'
    ? Response.json({ revision: 6, selectedNextId: null, items: [blocked, job] })
    : Response.json({ ...work, requests: [blocked, job] }));
  vi.stubGlobal('fetch', fetch);
  open(`/queue#request-${blocked.id}`, operator);
  const row = await screen.findByRole('article', { name: 'Tray · Request 44444444' });
  expect(document.activeElement).toBe(row);
  expect(row.querySelector('img')?.getAttribute('src')).toMatch(/^\/api\/catalog\/projects\/tray\/preview/);
  expect(screen.getAllByRole('article')).toHaveLength(2);
  expect(within(row).getByText('Choose next')).toHaveProperty('disabled', true);
  expect(screen.getByRole('link', { name: 'Workshop status' }).getAttribute('href')).toBe('/workshop');
  const move = screen.getByRole('button', { name: 'Move Tray 44444444 earlier' });
  fireEvent.click(move);
  expect(screen.getAllByRole('article')[0]).toBe(row);
  for (const button of screen.getAllByText('Choose next')) expect(button).toHaveProperty('disabled', true);
  expect(screen.getByRole('button', { name: 'History' })).toHaveProperty('disabled', true);
  expect(screen.getByRole('link', { name: 'Workshop status' }).getAttribute('aria-disabled')).toBe('true');
  fireEvent.click(screen.getByText('Discard order'));
  expect(screen.getAllByRole('article')[1]).toBe(row);
  expect(fetch).toHaveBeenCalledOnce();
  fireEvent.click(move);
  fireEvent.click(screen.getByText('Save queue order'));
  await screen.findByText('Queue order saved.');
  expect(JSON.parse(String(fetch.mock.calls[1][1]?.body))).toEqual({ orderedIds: [blocked.id, job.id], expectedRevision: 5 });
});

it('lets operators cancel only their own queued work, even when its source is blocked', async () => {
  const own = { ...job, id: '44444444-4444-4444-4444-444444444444', requester: operator, queuePosition: 2,
    selected: [{ assetId: 'file', available: false, unavailableReason: 'version_missing' }] };
  const fetch = vi.fn(async (_url: string, init?: RequestInit) => init?.method === 'PATCH'
    ? Response.json({ request: { ...own, status: 'canceled' } }) : Response.json({ ...work, requests: [job, own] }));
  vi.stubGlobal('fetch', fetch);
  open('/queue', operator);
  const row = within(await screen.findByRole('article', { name: 'Tray · Request 44444444' }));
  expect(screen.getAllByText('Cancel request')).toHaveLength(1);
  fireEvent.click(row.getByText('Cancel request'));
  fireEvent.click(row.getByText('Confirm cancel'));
  await screen.findByText('Request 44444444 canceled.');
  expect(fetch.mock.calls[1][0]).toBe(`/api/requests/${own.id}`);
  expect(JSON.parse(String(fetch.mock.calls[1][1]?.body))).toEqual({ action: 'cancel', expectedRevision: 5 });
});

it('shows instructions before approval, switches panels and keeps an operator note until approval', async () => {
  const request = { ...job, status: 'requested', notes: 'Use the tall version.', submissionId: null,
    selected: [{ assetId: 'part', versionId: 'v', name: 'Tall.stl', available: true, count: 3,
      colors: [{ slot: 0, label: 'Model', hex: '#0D78AD', swatch: null }] }] };
  const fetch = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(async url => url === '/api/requests/work'
    ? Response.json({ ...work, requests: [request] })
    : Response.json({ request: { ...request, history: [{ id: 'event', action: 'submit', toStatus: 'requested' }] } }));
  vi.stubGlobal('fetch', fetch);
  open('/queue', operator);
  const row = within(await screen.findByRole('article'));
  expect(row.getByText('Use the tall version.')).toBeTruthy();
  expect(row.getByText('Tall.stl / Model: Special request #0D78AD')).toBeTruthy();
  const files = row.getByRole('button', { name: 'Files 1', expanded: false });
  fireEvent.click(files);
  expect(row.getByText('Tall.stl')).toBeTruthy();
  expect(fetch).toHaveBeenCalledOnce();
  fireEvent.click(row.getByRole('button', { name: 'Add note' }));
  fireEvent.change(row.getByLabelText('Operator note'), { target: { value: 'Plate 2' } });
  expect(row.queryByText('Tall.stl')).toBeNull();
  const history = row.getByRole('button', { name: 'Request history' });
  fireEvent.click(history);
  await row.findByRole('list', { name: 'Print timeline' });
  fireEvent.click(history);
  expect(row.queryByRole('list')).toBeNull();
  fireEvent.click(row.getByRole('button', { name: 'Edit note' }));
  expect(row.getByLabelText('Operator note')).toHaveProperty('value', 'Plate 2');
  fireEvent.click(row.getByRole('button', { name: 'Approve and queue' }));
  await waitFor(() => expect(fetch.mock.calls.some(([, init]) => init?.method === 'PATCH')).toBe(true));
  const patch = fetch.mock.calls.find(([, init]) => init?.method === 'PATCH')!;
  expect(JSON.parse(String(patch[1]?.body))).toEqual({ action: 'approve', note: 'Plate 2', expectedRevision: 5 });
});

it('opens bookmarked operator history without fetching active work and returns to the queue', async () => {
  const fetch = vi.fn(async (url: string) => url === '/api/requests/work' ? Response.json(work)
    : Response.json({ items: [{ ...job, status: 'completed' }], total: 21, page: 2, pageSize: 20 }));
  vi.stubGlobal('fetch', fetch);
  open('/queue?history=2', operator);
  await screen.findByText('Completed');
  expect(fetch.mock.calls.map(([url]) => url)).toEqual(['/api/requests?scope=history&page=2&pageSize=20']);
  expect(screen.getByRole('button', { name: 'History', pressed: true })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Active work' }));
  await screen.findByText('Choose next');
  expect(screen.getByRole('button', { name: 'Active work', pressed: true })).toBeTruthy();
});

it('highlights all pending prints for an import and hands confirmation to the resulting job without approving it', async () => {
  const second = { ...pending, id: 'other', requester: { ...user, id: 'another' } };
  let confirmed = false;
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/requests/work') return Response.json({ ...work, pending: confirmed ? [second] : [pending, second, { ...pending, id: 'different', importId: null }],
      requests: confirmed ? [{ ...job, status: 'requested' }] : [] });
    if (url.endsWith('/print-options')) return Response.json({ items: [] });
    if (init?.method === 'POST') { confirmed = true; return Response.json({ request: job }); }
    return Response.json({ project: { files: [{ id: 'part', versionId: 'v', fileType: 'mesh', available: true, name: 'Tray.stl' }] } });
  });
  vi.stubGlobal('fetch', fetch);
  open(`/queue#import-${importId}`, operator);
  const row = await screen.findByRole('article', { name: 'Tray · Submission 22222222' });
  expect(document.activeElement).toBe(row);
  expect(document.querySelectorAll('[data-linked]')).toHaveLength(2);
  expect(screen.queryByText('Withdraw request')).toBeNull();
  fireEvent.click(within(row).getByText('Review files'));
  fireEvent.click(await within(row).findByRole('checkbox', { name: 'Tray.stl' }));
  fireEvent.click(within(row).getByText('Confirm files'));
  const request = await screen.findByRole('article', { name: 'Tray · Request 11111111' });
  await waitFor(() => expect(document.activeElement).toBe(request));
  expect(within(request).getByText('Approve and queue')).toHaveProperty('disabled', false);
  expect(fetch.mock.calls.filter(([, init]) => init?.method === 'POST' || init?.method === 'PATCH')).toHaveLength(1);
});

it('keeps the conflict visible when a requester withdraws during file review', async () => {
  let withdrawn = false;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/requests/work') return Response.json({ ...work, requests: [], pending: withdrawn ? [] : [pending] });
    if (url.endsWith('/print-options')) return Response.json({ items: [] });
    if (url.endsWith('/receipt')) return Response.json({ receipt: { ...pending, withdrawnAt: job.createdAt } });
    if (init?.method === 'POST') {
      withdrawn = true;
      return Response.json({ error: 'The queue changed.' }, { status: 409 });
    }
    return Response.json({ project: { files: [{ id: 'part', versionId: 'v', fileType: 'mesh', available: true, name: 'Tray.stl' }] } });
  }));
  open(`/queue#import-${importId}`, operator);
  fireEvent.click(await screen.findByText('Review files'));
  fireEvent.click(await screen.findByRole('checkbox', { name: 'Tray.stl' }));
  fireEvent.click(screen.getByText('Confirm files'));
  await screen.findByText('Withdrawn');
  expect(screen.getByRole('alert').textContent).toContain('Could not confirm Tray (22222222)');
  expect(screen.queryByText('Confirm files')).toBeNull();
});

it('allows withdrawing only a personal pending print, confirms the effect and moves it to history', async () => {
  let withdrawn = false;
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      withdrawn = true;
      return new Response(null, { status: 204 });
    }
    return Response.json({ ...mine, waiting: withdrawn ? [] : [{ ...pending, projectId: null, importStatus: 'submitted' }],
      closed: withdrawn ? [{ ...pending, withdrawnAt: '2026-12-24T11:00:00Z' }] : [] });
  });
  vi.stubGlobal('fetch', fetch);
  open(`/requests#submission-${submissionId}`);
  const active = await screen.findByRole('region', { name: 'Active requests' });
  expect(within(active).getByText('Awaiting import')).toBeTruthy();
  fireEvent.click(screen.getByText('Withdraw request'));
  expect(screen.getByText(/shared import and other requests won’t change/)).toBeTruthy();
  expect(fetch).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByText('Confirm withdrawal'));
  const history = await screen.findByRole('region', { name: 'History' });
  expect(within(history).getByText('Withdrawn')).toBeTruthy();
  expect(document.activeElement).toBe(within(history).getByRole('article'));
  expect(fetch.mock.calls[1]).toMatchObject([`/api/fulfillments/${submissionId}/withdraw`, { method: 'POST', body: '{}' }]);
  expect(screen.queryByText('Withdraw request')).toBeNull();
  expect(screen.getAllByRole('article')).toHaveLength(1);
  expect(screen.queryByText('From links')).toBeNull();
});

it.each(['request', 'submission'])('resolves an off-page %s link without exposing files or fetching more list pages', async kind => {
  const fetch = vi.fn(async (url: string) => {
    if (url.endsWith('/receipt')) return Response.json({ receipt: { ...pending, printRequestId: job.id } });
    if (url === `/api/requests/${job.id}`) return Response.json({ request: { ...job, status: 'completed',
      selected: [{ name: 'Hidden.stl', downloadUrl: '/secret' }],
      history: [{ action: 'submit', actor: operator, createdAt: job.createdAt, note: 'Hidden note' }] } });
    return Response.json(mine);
  });
  vi.stubGlobal('fetch', fetch);
  open(`/requests#${kind}-${kind === 'request' ? job.id : submissionId}`);
  const row = await screen.findByRole('article');
  expect(document.activeElement).toBe(row);
  expect(row.getAttribute('data-linked')).toBe('true');
  expect(screen.queryByText('Withdraw request')).toBeNull();
  expect(screen.queryByRole('button', { name: /Files|Add note/ })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Request history' }));
  await waitFor(() => expect(screen.getByRole('list', { name: 'Print timeline' }).textContent).toContain('Print requested by link'));
  expect(screen.getByText('Files confirmed')).toBeTruthy();
  expect(screen.queryByText(/Hidden/)).toBeNull();
  expect(fetch.mock.calls.filter(([url]) => url.startsWith('/api/requests/mine'))).toHaveLength(1);
});
