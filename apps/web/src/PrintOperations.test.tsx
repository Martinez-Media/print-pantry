import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { PrinterStatus, PrintOption, PrintSettings } from '@print-pantry/contracts';
import { AmsImport } from './AmsImport.js';
import { afterEach, expect, it, vi } from 'vitest';
import { FarmEntry, FulfillmentReview, OptionEditor } from './PrintOperations.js';
import { PrinterStatusPanel } from './PrinterStatus.js';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const settings: PrintSettings = {
  revision: 8, printers: [{ id: 'p', name: 'Printer A', available: true }],
  swatches: [{ id: 's', material: 'PLA', color: 'Sage', hex: '#cceecc', available: true, version: 'old' }],
};

const project = { id: '42', files: [{
  id: 'part', versionId: 'asset-version', name: 'Part.stl', relativePath: null, variant: null,
  fileType: 'mesh' as const, extension: 'stl', size: 20, available: true, clientPath: null, downloadUrl: null, previewUrl: null,
}] };
const option: PrintOption = {
  projectId: project.id, id: 'kit', name: 'Complete', variantNote: null, isDefault: false, available: true,
  version: 'option-version', selected: [{ assetId: 'part', versionId: 'asset-version', count: 2 }],
};

it('keeps selected AMS names through polling and requires a new review after a spool changes', async () => {
  const slot = { unit: 1, slot: 1, material: 'PLA', color: '#0067BF', estimatedPercent: 81, state: 'loaded' as const };
  const report: PrinterStatus = {
    printerId: 'p', connection: 'receiving', lastReportAt: null, job: { state: null, progressPercent: null },
    activeAttempt: null, external: null, slots: [slot, { ...slot, slot: 2, color: '#CCEECC' }, { ...slot, slot: 3, material: null }],
  };
  const reload = vi.fn();
  const review = (current: PrinterStatus) => <AmsImport settings={settings} printers={settings.printers}
    report={current} reports={[current]} select={vi.fn()} close={vi.fn()} reload={reload} />;
  const fetch = vi.fn().mockResolvedValue(Response.json({}));
  vi.stubGlobal('fetch', fetch);
  const view = render(review(report));
  expect(screen.getByText(/Already saved/)).toBeTruthy();
  expect(screen.getByText(/Missing material or color/)).toBeTruthy();
  fireEvent.click(screen.getByText('Select all 1'));
  fireEvent.change(screen.getByLabelText(/Color name for/), { target: { value: 'Ocean' } });
  view.rerender(review({ ...report, slots: [{ ...slot, estimatedPercent: 80 }] }));
  expect(screen.getByDisplayValue('Ocean')).toBeTruthy();
  view.rerender(review({ ...report, slots: [{ ...slot, color: '#FFFFFF' }] }));
  expect(screen.getByText('Import 1 swatch')).toHaveProperty('disabled', true);
  expect(fetch).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('Review current slots'));
  fireEvent.click(screen.getByText('Select all 1'));
  fireEvent.click(screen.getByText('Import 1 swatch'));
  await screen.findByText(/Added 1 swatch. 0 available/);
  expect(JSON.parse(fetch.mock.calls[0][1].body)).toMatchObject({ expectedRevision: 8,
    swatches: [{ material: 'PLA', hex: '#FFFFFF', color: 'White', available: false }] });
  expect(reload).toHaveBeenCalledOnce();
});

it('ignores a pre-offline printer response even if it resolves after reconnect', async () => {
  let finishFirst!: (response: Response) => void;
  let finishSecond!: (response: Response) => void;
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockReturnValueOnce(new Promise(resolve => { finishFirst = resolve; }))
    .mockReturnValueOnce(new Promise(resolve => { finishSecond = resolve; }));
  vi.stubGlobal('fetch', fetch);
  render(<PrinterStatusPanel printers={settings.printers} refresh={0} />);
  fireEvent.click(screen.getByText('Printer status and filament'));
  await waitFor(() => expect(fetch).toHaveBeenCalledOnce());
  fireEvent(window, new Event('offline'));
  fireEvent(window, new Event('online'));
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(true);
  await act(async () => finishFirst(Response.json({ printers: [{
    printerId: 'p', connection: 'receiving', slots: [], job: { state: 'RUNNING', progressPercent: 12 },
    activeAttempt: { requestId: 'request', reference: 'old', matchRemainingMs: 1000 },
  }] })));
  expect(screen.queryByText(/Matched this attempt/)).toBeNull();
  await act(async () => finishSecond(Response.json({ printers: [] })));
  expect(screen.getByText(/Printer monitoring is off/)).toBeTruthy();
});

it('preserves dirty farm inputs but prevents saving them against a refreshed revision', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({}));
  vi.stubGlobal('fetch', fetch);
  const onChanged = vi.fn();
  const entries = ({ revision, printers, swatches }: PrintSettings) => <>
    <FarmEntry kind="printer" printer={printers[0]} revision={revision} onChanged={onChanged} />
    <FarmEntry kind="swatch" swatch={swatches[0]} revision={revision} onChanged={onChanged} />
  </>;
  const page = render(entries(settings));
  fireEvent.change(screen.getByDisplayValue('Printer A'), { target: { value: 'My printer' } });
  fireEvent.change(screen.getByDisplayValue('Sage'), { target: { value: 'My color' } });
  page.rerender(entries({ revision: 9, printers: [{ ...settings.printers[0], name: 'Printer B' }],
    swatches: [{ ...settings.swatches[0], color: 'Blue', version: 'new', available: false }] }));
  expect(screen.getByDisplayValue('My printer')).toBeTruthy();
  expect(screen.getByDisplayValue('My color')).toBeTruthy();
  fireEvent.click(screen.getByText('Save printer'));
  fireEvent.click(screen.getByText('Save swatch'));
  expect(fetch).not.toHaveBeenCalled();
  for (const button of screen.getAllByText('Discard draft and load latest')) fireEvent.click(button);
  expect(screen.getByDisplayValue('Printer B')).toBeTruthy();
  fireEvent.change(screen.getByDisplayValue('Blue'), { target: { value: 'Azure' } });
  fireEvent.click(screen.getByText('Save swatch'));
  await waitFor(() => expect(onChanged).toHaveBeenCalledOnce());
  expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toMatchObject({ expectedRevision: 9, color: 'Azure', available: false });
});

it('blocks a second option save after a conflict until the operator discards and reopens the latest option', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({}))
    .mockResolvedValueOnce(Response.json({ error: 'Queue changed', currentRevision: 9 }, { status: 409 }));
  vi.stubGlobal('fetch', fetch);
  const onSaved = vi.fn();
  const page = render(<OptionEditor project={project} options={[option]} revision={8} onSaved={onSaved} />);
  fireEvent.click(screen.getByText('Manage print options'));
  const open = () => fireEvent.change(screen.getByLabelText('Edit option'), { target: { value: option.id } });
  open();
  fireEvent.change(screen.getByLabelText('Option name'), { target: { value: 'My version' } });
  fireEvent.click(screen.getByText('Save print option'));
  await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
  expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toMatchObject({ expectedRevision: 8, name: 'My version' });
  fireEvent.click(screen.getByText('Save print option'));
  page.rerender(<OptionEditor project={project} options={[{ ...option, name: 'Latest', isDefault: true }]}
    revision={9} onSaved={onSaved} />);
  fireEvent.click(screen.getByText('Save print option'));
  expect(fetch).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByText('Discard draft and load latest'));
  open();
  expect(screen.getByLabelText('Option name')).toHaveProperty('value', 'Latest');
  fireEvent.change(screen.getByLabelText('Option name'), { target: { value: 'Reviewed' } });
  fireEvent.click(screen.getByText('Save print option'));
  await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(2));
  expect(JSON.parse(String(fetch.mock.calls[1][1]?.body))).toMatchObject({ expectedRevision: 9, name: 'Reviewed', isDefault: true });
});

it('pins the reviewed option in a fulfillment and clears the selection on conflict', async () => {
  const fetch = vi.fn(async (url: string, init?: RequestInit) => init?.method === 'POST'
    ? Response.json({ error: 'Option changed' }, { status: 409 })
    : Response.json(url.endsWith('/print-options') ? { items: [option] } : { project }));
  vi.stubGlobal('fetch', fetch);
  const onConflict = vi.fn();
  render(<MemoryRouter><FulfillmentReview revision={8} disabled={false} onSaved={vi.fn()} onConflict={onConflict} item={{
    id: 'submission', projectId: project.id, projectName: 'Tray', requester: { id: 'user', username: 'Guest', role: 'requester' },
    sourceUrl: null, importId: null, notes: null, title: null, createdAt: '', intent: 'print',
    print: { quantity: 1, preference: { kind: 'operator' }, swatch: null },
  }} /></MemoryRouter>);
  fireEvent.click(screen.getByText('Review files'));
  await screen.findByText('Complete');
  fireEvent.change(screen.getByLabelText('Use a print option'), { target: { value: option.id } });
  fireEvent.click(screen.getByText('Confirm files'));
  await waitFor(() => expect(onConflict).toHaveBeenCalledOnce());
  expect(JSON.parse(String(fetch.mock.calls.find(([, init]) => init?.method === 'POST')?.[1]?.body)))
    .toMatchObject({ optionId: option.id, optionVersion: option.version, selected: option.selected });
  await screen.findByText('Complete');
  expect((screen.getByText('Confirm files') as HTMLButtonElement).disabled).toBe(true);
});
