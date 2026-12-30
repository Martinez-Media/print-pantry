import { expect } from '@playwright/test';
import type { PrinterStatus, PrintRequestDetail, PrintSettings } from '@print-pantry/contracts';
import { chooseFiles, read, signIn, test } from './household';

test('only operators see reported filament, independently of manual settings, on desktop and mobile', async ({ operator, page }) => {
  const name = 'Workshop X1 Carbon';
  const summary = 'Printer status and filament';
  await operator.getByRole('link', { name: 'Settings', exact: true }).click();
  const create = operator.getByRole('group', { name: 'New printer' });
  await create.getByLabel('Printer name').fill(name);
  await create.getByLabel('Printer model').selectOption('x1c');
  await create.getByLabel('Available').uncheck();
  await create.getByRole('button', { name: 'Add printer' }).click();
  const printer = operator.getByRole('region', { name, exact: true });
  await expect(printer).toBeVisible();
  const before = await read<PrintSettings>(operator, 'print-settings');
  const printerId = before.printers.find(printer => printer.name === name)!.id;
  expect(before.printers.find(printer => printer.id === printerId)?.model).toBe('x1c');
  await printer.getByRole('link', { name: 'View queue' }).click();
  const disclosure = operator.getByText(summary, { exact: true });
  await disclosure.click();
  await expect(operator.getByText(/Printer monitoring is off/)).toBeVisible();
  await disclosure.click();
  await expect(operator.getByText(/Printer monitoring is off/)).toHaveCount(0);
  const status: PrinterStatus = {
    printerId, connection: 'receiving', lastReportAt: new Date().toISOString(),
    job: { state: 'RUNNING', progressPercent: 36 }, activeAttempt: null,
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
  await operator.getByRole('link', { name: 'Workshop status' }).click();
  await expect(operator.getByRole('progressbar')).toHaveAttribute('value', '36');
  await expect(operator.locator('main button')).toHaveCount(0);
  await operator.getByRole('link', { name: 'Active work' }).click();
  await operator.getByRole('link', { name: 'Manage printers' }).click();
  await printer.getByText('Edit printer').click();
  await expect(printer.getByLabel('Available for jobs')).not.toBeChecked();
  await expect(printer.getByText(/remove it from server monitoring/)).toBeVisible();
  await printer.getByRole('link', { name: 'Import from AMS' }).click();
  const review = operator.getByRole('region', { name: 'Import from AMS' });
  await review.getByText('Skipped slots (7)').click();
  await expect(review.getByText(/Same as AMS 1/)).toBeVisible();
  await review.getByRole('button', { name: 'Select all 1' }).click();
  await expect(review.getByLabel('Available for requests')).not.toBeChecked();
  await review.getByLabel('Color name for AMS 1 · Slot 1').fill('Sage');
  await review.getByLabel('Available for requests').check();
  for (const width of [360, 1280]) {
    await operator.setViewportSize({ width, height: 800 });
    await expect(review.getByLabel('Color name for AMS 1 · Slot 1')).toHaveValue('Sage');
    expect(await operator.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
  const submitted = operator.waitForRequest(`**/api/printers/${printerId}/swatches`);
  await review.getByRole('button', { name: 'Import 1 swatch' }).click();
  expect((await submitted).postDataJSON()).toEqual({ expectedRevision: before.revision, swatches: [
    { unit: 1, slot: 1, material: 'PLA', hex: '#6BAA79', color: 'Sage', available: true },
  ] });
  // A mocked browser report is not sufficient: the API must have its own live reading.
  await expect(review.getByRole('alert')).toContainText('No current AMS report');
  expect(await read<PrintSettings>(operator, 'print-settings')).toEqual(before);
  await signIn(page, 'syntheticrequester');
  await page.getByRole('link', { name: 'Requests', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Your requests' })).toBeVisible();
  await expect(page.getByText(summary)).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Settings' })).toHaveCount(0);
  await page.goto('/settings/materials');
  await expect(page.getByRole('alert')).toContainText('requires operator access');
  await page.goto('/workshop');
  await expect(page.getByRole('alert')).toContainText('requires operator access');
});

test('copying a Studio name and observing a match never drives the printer or finishes the attempt', async ({ operator, page }) => {
  test.setTimeout(90_000);
  await signIn(page, 'syntheticrequester');
  await chooseFiles(page);
  await page.getByRole('checkbox', { name: /part 01\.stl/i }).check();
  const submitted = page.waitForResponse('**/api/requests');
  await page.getByRole('button', { name: 'Submit print request' }).click();
  const { request } = await (await submitted).json() as { request: PrintRequestDetail };
  const settings = () => read<PrintSettings>(operator, 'print-settings');
  const name = 'Attempt matching X1';
  const created = await operator.request.post('/api/printers', {
    data: { name, available: true, expectedRevision: (await settings()).revision },
  });
  expect(created.status()).toBe(200);
  const printerId = (await settings()).printers.find(p => p.name === name)!.id;
  await operator.getByRole('link', { name: 'Queue', exact: true }).click();
  const card = operator.locator(`#request-${request.id}`);
  const click = (name: string) => card.getByRole('button', { name, exact: true }).click();
  await expect(card.getByText(`On approval: ${name}`)).toBeVisible();
  await click('Approve and queue');
  await expect(card.getByText(name, { exact: true })).toBeVisible();
  await expect(card.getByRole('button', { name: 'Choose next' })).toBeEnabled();
  await click('Unassign printer');
  await expect(card.getByText('Unassigned', { exact: true })).toBeVisible();
  await click(`Assign to ${name}`);
  await expect(card.getByText(name, { exact: true }).filter({ visible: true })).toBeVisible();
  await click('Choose next');
  await click('Mark printing');
  await expect(card.getByText('Printing', { exact: true })).toBeVisible();
  const detail = async () => (await read<{ request: PrintRequestDetail }>(operator, `requests/${request.id}`)).request;
  const before = await detail();
  const reference = `PP-${before.activeAttemptId!.replaceAll('-', '')}`;
  const status: PrinterStatus = {
    printerId, lastReportAt: new Date().toISOString(), connection: 'receiving', slots: [], external: null,
    job: { state: 'FINISH', progressPercent: 100 }, activeAttempt: { requestId: request.id, reference, matchRemainingMs: 60_000 },
  };
  const writes: string[] = [];
  operator.on('request', request => { if (request.method() !== 'GET') writes.push(request.url()); });
  await operator.route('**/api/printer-status', route => route.fulfill({ json: { printers: [status] } }));
  await operator.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  const disclosure = operator.getByText('Printer status and filament', { exact: true });
  await disclosure.click();
  const panel = operator.locator('.printer-observation');
  await expect(panel.getByText('Matched this attempt. Job: finish · 100%')).toBeVisible();
  await expect(panel.getByRole('button')).toHaveCount(1);
  await expect(panel.getByRole('link')).toHaveAttribute('href', `#request-${request.id}`);
  for (const width of [1280, 360]) {
    await operator.setViewportSize({ width, height: 800 });
    await expect(panel.getByText(reference)).toBeVisible();
    expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth)).toBe(true);
  }
  await panel.getByRole('button', { name: 'Copy job name' }).click();
  await expect(panel.getByRole('status')).toHaveText('Copied.');
  expect(await operator.evaluate(() => navigator.clipboard.readText())).toBe(reference);
  await operator.context().setOffline(true);
  await expect(operator.getByText(/You’re offline/)).toBeVisible();
  await expect(panel).toHaveCount(0);
  status.activeAttempt = { requestId: request.id, reference, matchRemainingMs: 800 };
  await operator.context().setOffline(false);
  await expect(panel.getByText(/Matched this attempt/)).toBeVisible();
  await expect(panel.getByText(/No confirmed match/)).toBeVisible();
  await expect(panel.getByText(/Matched this attempt/)).toHaveCount(0);
  expect(writes).toEqual([]);
  expect(await detail()).toEqual(before);
  await page.getByRole('link', { name: 'Requests', exact: true }).click();
  await expect(page.locator(`#request-${request.id}`)).toBeVisible();
  await expect(page.getByText(reference)).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Copy job name' })).toHaveCount(0);
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  await operator.route('**/api/requests/work', async route => { await hold; await route.continue(); }, { times: 1 });
  status.activeAttempt = null;
  await click('Mark completed');
  await click('Confirm complete');
  try {
    await expect(panel.getByText('Job: finish · 100%', { exact: true })).toBeVisible();
    await expect(panel.getByRole('button')).toHaveCount(0);
    await expect(card).toBeVisible();
  } finally { release(); }
  await expect(card).toHaveCount(0);
  // The following household journeys share this database and exercise unassigned attempts.
  const removed = await operator.request.delete(`/api/printers/${printerId}`, {
    data: { expectedRevision: (await settings()).revision },
  });
  expect(removed.status()).toBe(200);
});
