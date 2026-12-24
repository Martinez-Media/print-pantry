import { expect } from '@playwright/test';
import type { PrinterStatus, PrintRequestDetail, PrintSettings } from '@print-pantry/contracts';
import { chooseFiles, read, signIn, test } from './household';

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
  await expect(original.getByLabel('Available')).not.toBeChecked();
  await expect(original.getByLabel('Printer name')).toHaveValue('Unsaved edit');
  expect(await read<PrintSettings>(operator, 'print-settings')).toEqual(before);
  await signIn(page, 'syntheticrequester');
  await page.getByRole('link', { name: 'Requests', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Your requests' })).toBeVisible();
  await expect(page.getByText(summary)).toHaveCount(0);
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
  const card = operator.getByRole('article', { name: `Desk Tray · Request ${request.id}` });
  const click = (name: string) => card.getByRole('button', { name, exact: true }).click();
  await click('Approve and queue');
  await card.getByLabel('Printer', { exact: true }).selectOption(printerId);
  await click('Assign printer');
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
});
