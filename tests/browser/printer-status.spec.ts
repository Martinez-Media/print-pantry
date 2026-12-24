import { expect } from '@playwright/test';
import type { PrinterStatus, PrintSettings } from '@print-pantry/contracts';
import { read, signIn, test } from './household';

test('only operators see reported filament, independently of manual settings, on desktop and mobile', async ({ operator, page }) => {
  const name = 'Workshop X1 Carbon';
  const summary = 'Printer status and filament';
  await operator.getByRole('link', { name: 'Queue', exact: true }).click();
  await operator.getByText('Printers and palette', { exact: true }).click();
  const create = operator.getByRole('group', { name: 'New printer' });
  await create.getByLabel('Printer name').fill(name);
  await create.getByLabel('Available').uncheck();
  await create.getByRole('button', { name: 'Add printer' }).click();
  const original = operator.getByRole('group', { name, exact: true });
  await expect(original).toBeVisible();
  const before = await read<PrintSettings>(operator, 'print-settings');
  const printerId = before.printers.find(printer => printer.name === name)!.id;
  const disclosure = operator.getByText(summary, { exact: true });
  await disclosure.click();
  await expect(operator.getByText(/Printer monitoring is off/)).toBeVisible();
  await disclosure.click();
  await expect(operator.getByText(/Printer monitoring is off/)).toHaveCount(0);
  await original.getByLabel('Printer name').fill('Unsaved edit');
  const status: PrinterStatus = {
    printerId, connection: 'receiving', lastReportAt: new Date().toISOString(),
    job: { state: 'RUNNING', progressPercent: 36 },
    slots: Array.from({ length: 8 }, (_, i) => ({
      unit: Math.floor(i / 4) + 1, slot: i % 4 + 1,
      state: (['loaded', 'empty', 'scanning', 'unknown', 'stale'] as const)[i % 5],
      material: i % 5 === 0 ? 'PLA' : null, color: i % 5 === 0 ? '#6BAA79' : null, estimatedPercent: i === 0 ? 0 : null,
    })),
    external: { material: 'TPU', color: null },
  };
  await operator.route('**/api/printer-status', route => route.fulfill({ json: { printers: [status] } }));
  await disclosure.click();
  const list = operator.getByRole('list', { name: `${name} AMS slots` });
  await expect(list.getByRole('listitem')).toHaveCount(8);
  await expect(operator.getByText('Job: running · 36%')).toBeVisible();
  await expect(operator.getByText(/External spool:/)).toContainText('TPU');
  for (const width of [1280, 360]) {
    await operator.setViewportSize({ width, height: 800 });
    for (const text of ['AMS 2 · Slot 4', 'Est. 0% left', 'Amount unknown', 'empty', 'scanning', 'stale', 'unknown']) {
      await expect(list.getByText(text, { exact: true }).first()).toBeVisible();
    }
    expect(await list.evaluate(element => element.scrollWidth <= element.clientWidth &&
      element.getBoundingClientRect().right <= window.innerWidth)).toBe(true);
  }
  await expect(original.getByLabel('Available')).not.toBeChecked();
  await expect(original.getByLabel('Printer name')).toHaveValue('Unsaved edit');
  expect(await read<PrintSettings>(operator, 'print-settings')).toEqual(before);
  await signIn(page, 'syntheticrequester');
  await page.getByRole('link', { name: 'Requests', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Your requests' })).toBeVisible();
  await expect(page.getByText(summary)).toHaveCount(0);
});
