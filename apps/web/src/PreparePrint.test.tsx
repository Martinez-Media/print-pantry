import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { PrintPreparation, PrintRequestSummary } from '@print-pantry/contracts';
import { PreparePrint } from './PreparePrint.js';

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const printer = { id: 'printer', name: 'Workshop', available: true };
const request: PrintRequestSummary = {
  id: 'job', projectId: 'tray', projectName: 'Tray', printer, activeAttemptId: null, status: 'queued',
  requester: { id: 'alex', username: 'Alex', role: 'requester' }, quantity: 2, notes: null, material: null, color: null,
  queuePosition: 1, createdAt: '', updatedAt: '', selected: [{
    assetId: 'part', versionId: 'v1', name: 'Tray.3mf', relativePath: '', count: 3, fileType: 'source', variant: null,
    extension: '3mf', size: 42, contentHash: 'hash', available: true, unavailableReason: null, downloadUrl: '/api/original',
  }],
};
const preparation: PrintPreparation = {
  printer, jobName: 'Tray for Alex', revision: 'reviewed', detail: 'fine', nozzle: 0.4, layerHeight: 0.12,
  warnings: ['Check the second color.'], canExport: true,
  files: [{ assetId: 'part', name: 'Tray.3mf', slots: [
    { slot: 0, label: 'Base', hex: '#0070CD', material: 'PLA', ams: { unit: 1, slot: 3 } },
    { slot: 1, label: 'Trim', hex: '#DDCC00', material: null, ams: null },
  ] }],
};

function attachment() {
  return new Response(new Uint8Array([80, 75]), {
    headers: { 'Content-Type': 'model/3mf', 'Content-Disposition': 'attachment; filename="Tray.3mf"' },
  });
}

function toggle() {
  fireEvent.click(screen.getByRole('button', { name: 'Prepare print' }));
}

it('reviews filament on demand and downloads only the confirmed revision and compatible settings', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json(preparation)).mockResolvedValueOnce(attachment());
  vi.stubGlobal('fetch', fetch);
  const create = vi.fn(() => 'blob:tray');
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL = create;
    static revokeObjectURL = vi.fn();
  });
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  render(<PreparePrint request={request} />);
  expect(fetch).not.toHaveBeenCalled();
  toggle();
  await screen.findByText('AMS 1 · Slot 3');
  expect(fetch.mock.calls[0][0]).toBe('/api/requests/job/preparation');
  expect(screen.getByText('Base · PLA · #0070CD')).toBeTruthy();
  expect(screen.getByText(/No match/)).toBeTruthy();
  expect(screen.getByText('Check the second color.')).toBeTruthy();
  expect(screen.getByText(/Workshop · 2 copies/)).toBeTruthy();
  expect(screen.getByText(/Bambu Studio before slicing/)).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Download original Tray.3mf' }).getAttribute('href')).toBe('/api/original');
  const height = screen.getByLabelText('Layer height');
  expect(height).toHaveProperty('value', '0.12');
  fireEvent.change(screen.getByLabelText('Nozzle'), { target: { value: '0.2' } });
  expect(within(height).queryByText('0.12 mm')).toBeNull();
  expect(height).toHaveProperty('value', '0.08');
  fireEvent.change(height, { target: { value: '0.06' } });
  expect(fetch).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByText('Download prepared 3MF'));
  await waitFor(() => expect(click).toHaveBeenCalledOnce());
  expect(fetch).toHaveBeenCalledTimes(2);
  const [url, init] = fetch.mock.calls[1];
  expect(url).toBe('/api/requests/job/preparation');
  expect(init).toMatchObject({ method: 'POST', credentials: 'same-origin' });
  expect(JSON.parse(String(init?.body))).toEqual({ revision: 'reviewed', nozzle: 0.2, layerHeight: 0.06, confirm: true });
  expect(create).toHaveBeenCalledOnce();
  expect(click.mock.contexts[0]).toHaveProperty('download', 'Tray.3mf');
});

it('requires a deliberate operator color for a part with only an example color', async () => {
  const [file] = preparation.files;
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json({ ...preparation,
    files: [{ ...file, slots: [{ ...file.slots[1], needsColor: true }] }] })).mockResolvedValueOnce(attachment());
  vi.stubGlobal('fetch', fetch);
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL = () => 'blob:example';
    static revokeObjectURL = vi.fn();
  });
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  render(<PreparePrint request={request} />);
  toggle();
  const button = await screen.findByText('Download prepared 3MF');
  expect(button).toHaveProperty('disabled', true);
  fireEvent.change(screen.getByLabelText(/Choose a color/), { target: { value: '#321fed' } });
  fireEvent.click(button);
  await waitFor(() => expect(click).toHaveBeenCalledOnce());
  expect(JSON.parse(String(fetch.mock.calls[1][1]?.body)).colors).toEqual(['#321fed']);
});

it('requires a fresh review after a conflict and blocks export when the refreshed file is unsupported', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json(preparation))
    .mockResolvedValueOnce(Response.json({ error: 'Changed' }, { status: 409 }))
    .mockResolvedValueOnce(Response.json({ ...preparation, canExport: false, revision: 'new' }));
  vi.stubGlobal('fetch', fetch);
  render(<PreparePrint request={{ ...request, selected: [...request.selected, {
    ...request.selected[0], assetId: 'other', downloadUrl: '//outside.invalid/other',
  }] }} />);
  toggle();
  fireEvent.click(await screen.findByText('Download prepared 3MF'));
  expect((await screen.findByRole('alert')).textContent).toMatch(/changed/);
  expect(screen.queryByText('Download prepared 3MF')).toBeNull();
  fireEvent.click(screen.getByText('Refresh preparation'));
  expect(await screen.findByText('Download prepared 3MF')).toHaveProperty('disabled', true);
  expect(screen.getAllByRole('link')).toHaveLength(1);
  expect(screen.getByText('Original unavailable')).toBeTruthy();
});

it('removes the reviewed files and download controls when operator access is lost', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json(preparation))
    .mockResolvedValueOnce(Response.json({ error: 'Forbidden' }, { status: 403 })));
  render(<PreparePrint request={request} />);
  toggle();
  fireEvent.click(await screen.findByText('Download prepared 3MF'));
  expect((await screen.findByRole('alert')).textContent).toMatch(/operator account/);
  expect(screen.queryByRole('link')).toBeNull();
  expect(screen.queryByText('Download prepared 3MF')).toBeNull();
});

it('aborts a pending download on close and ignores a late attachment', async () => {
  let finish!: (response: Response) => void;
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json(preparation))
    .mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  vi.stubGlobal('fetch', fetch);
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  render(<PreparePrint request={request} />);
  toggle();
  fireEvent.click(await screen.findByText('Download prepared 3MF'));
  expect(screen.getByText('Preparing 3MF…')).toHaveProperty('disabled', true);
  toggle();
  expect(fetch.mock.calls[1][1]?.signal?.aborted).toBe(true);
  await act(async () => finish(attachment()));
  expect(click).not.toHaveBeenCalled();
});
