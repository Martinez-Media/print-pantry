import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import type { PrinterStatus, PrintSettings } from '@print-pantry/contracts';
import { SettingsPage } from './SettingsPage.js';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function renderSettings(connection: PrinterStatus['connection']) {
  const settings: PrintSettings = {
    revision: 2, printers: [{ id: 'p', name: 'Workshop', available: true }],
    swatches: [
      { id: 'a', version: '1', material: 'PLA', color: 'Sage', hex: '#cceecc', available: false },
      { id: 'b', version: '1', material: 'PLA', color: 'Snow', hex: '#ffffff', available: true },
    ],
  };
  const report: PrinterStatus = {
    printerId: 'p', connection, lastReportAt: null, job: { state: null, progressPercent: null }, activeAttempt: null, external: null,
    slots: [{ unit: 1, slot: 1, material: 'PLA', color: '#CCEECC', estimatedPercent: null, state: 'loaded' }],
  };
  vi.stubGlobal('fetch', vi.fn(async (path: string) => Response.json(path === '/api/print-settings' ? settings : { printers: [report] })));
  render(<MemoryRouter initialEntries={['/settings/printers']}><Routes>
    <Route path="/settings/printers" element={<SettingsPage section="printers" operatorId="op" pendingCount={3} />} />
    <Route path="/settings/materials" element={<SettingsPage section="materials" operatorId="op" />} />
  </Routes></MemoryRouter>);
}

it('keeps queue assignments and offered colors independent of disconnected reports', async () => {
  renderSettings('disconnected');
  await screen.findByText('Disconnected');
  expect(screen.getByRole('link', { name: 'Users' }).textContent).toContain('3');
  expect(screen.getByText('Available for jobs', { selector: 'dd' })).toBeTruthy();
  fireEvent.click(screen.getByRole('link', { name: 'Add a swatch manually' }));
  await screen.findByText(/Loaded colors are unknown/);
  expect(screen.getByText('2 saved · 1 offered for requests')).toBeTruthy();
  expect(screen.getByText('Add a swatch manually').closest('details')?.open).toBe(true);
  expect(screen.queryByText(/Loaded in AMS/)).toBeNull();
});

it('matches loaded swatches by material and hex without treating them as offered', async () => {
  renderSettings('receiving');
  fireEvent.click(await screen.findByRole('link', { name: 'Import from AMS' }));
  expect(await screen.findByText('Hidden · Loaded in AMS')).toBeTruthy();
  expect(screen.getByText('Offered')).toBeTruthy();
  expect(screen.getByText(/Already saved as PLA · Sage/)).toBeTruthy();
});
