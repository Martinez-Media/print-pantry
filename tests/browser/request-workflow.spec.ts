import { lstat, readFile, realpath, rename } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { expect, type Browser, type Locator, type Page } from '@playwright/test';
import { colorMeshMediaType } from '@print-pantry/contracts';
import { baseURL, chooseFiles as openProject, openProject as openOverview, signIn, syntheticStorage, test } from './household';

test.describe.configure({ mode: 'serial' });
test.setTimeout(90_000);

test('keyboard return, a full palette and a lost session preserve the exact personal request', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page, 'syntheticguest');
  const search = page.getByLabel('Search projects');
  await search.fill('Desk Tray');
  await search.press('Enter');
  const tray = page.getByRole('link', { name: 'Open Desk Tray · Available', exact: true });
  await expect(page).toHaveURL(/q=Desk\+Tray/);
  await tray.focus();
  await tray.press('Enter');
  await expect(page.getByRole('heading', { name: 'Desk Tray', exact: true })).toBeFocused();
  await page.getByRole('tab', { name: 'Overview' }).focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('tab', { name: 'Request', selected: true })).toBeFocused();
  await page.getByRole('button', { name: 'Back to results' }).click();
  await expect(tray).toBeFocused();
  await expect(search).toHaveValue('Desk Tray');
  const palette = Array.from({ length: 16 }, (_, i) => ({
    id: `sample-${i}`, material: 'PLA', color: `Ocean ${i}`, available: true, version: 'preview', hex: '#135796',
  }));
  await page.route('**/api/print-settings', route => route.fulfill({ json: { revision: 1, printers: [], swatches: palette } }));
  await tray.click();
  await page.getByRole('tab', { name: 'Request' }).click();
  const show = page.getByRole('button', { name: 'Show all 16 colors' });
  await expect(show).toBeVisible();
  const submit = page.getByRole('button', { name: 'Submit print request' });
  for (const width of [320, 390, 1365]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(page.getByRole('tab', { name: 'Request', selected: true })).toBeVisible();
    expect(await page.locator('.print-choices .choice-list').evaluate(el => el.getBoundingClientRect().height)).toBeLessThan(180);
    await expect(submit).toBeInViewport();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
  await show.click();
  await page.getByRole('radio', { name: /Ocean 15/ }).check();
  await expect(page.getByRole('group', { name: 'Request summary' })).toContainText('Ocean 15');
  await page.getByRole('radio', { name: 'Operator choice' }).check();
  const notes = page.getByRole('textbox', { name: 'Notes', exact: true });
  await notes.fill('The tall version');
  expect((await page.request.post('/api/auth/logout')).status()).toBe(204);
  let attempts = 0;
  page.on('request', req => { if (req.method() === 'POST' && req.url().endsWith('/api/fulfillments')) attempts++; });
  await submit.click();
  await expect(page.getByRole('heading', { name: 'Sign in again' })).toBeVisible();
  await page.getByLabel('Password', { exact: true }).fill(process.env.PANTRY_E2E_PASSWORD!);
  await page.getByRole('button', { name: 'Resume my work' }).click();
  await expect(notes).toHaveValue('The tall version');
  expect(attempts).toBe(1);
  await submit.click();
  const track = page.getByRole('link', { name: 'Track this print' });
  await expect(track).toHaveAttribute('href', /^\/requests#submission-/);
  await track.click();
  const receipt = page.locator('article[data-linked]');
  await expect(receipt).toBeFocused();
  await expect(receipt).toContainText('The tall version');
  await receipt.getByRole('button', { name: 'Withdraw request' }).click();
  await receipt.getByRole('button', { name: 'Confirm withdrawal' }).click();
  await expect(receipt).toContainText('Withdrawn');
  await page.reload();
  await expect(receipt).toContainText('Withdrawn');
});

test('keeps print controls separated when special requests expand', async ({ operator }) => {
  await openProject(operator);
  for (const width of [390, 1365]) {
    await operator.setViewportSize({ width, height: 844 });
    const form = operator.getByRole('region', { name: 'Request this print' });
    await form.getByLabel('Special request').check();
    const option = form.getByRole('button', { name: 'Model Choose exact files' });
    expect(await option.evaluate(el => el.getBoundingClientRect().height)).toBeGreaterThanOrEqual(40);
    await expect(operator.getByRole('heading', { name: 'Print options' })).toBeHidden();
    await expect(form.getByRole('group', { name: 'Request summary' })).toBeVisible();
    await expectMaterialField(form);
  }
  await operator.getByRole('link', { name: 'Model links', exact: true }).click();
  const link = operator.getByRole('region', { name: 'Add a model link' });
  await link.getByLabel('Request a print').check();
  await link.getByLabel('Special request').check();
  await expectMaterialField(link);
});

async function expectMaterialField(form: Locator) {
  const field = form.getByRole('textbox', { name: 'Describe your material or color' });
  await expect(async () => {
    const { gap, width, available } = await field.evaluate(input => {
      const choices = input.closest('fieldset')!.querySelector('.choice-list')!.getBoundingClientRect();
      const box = input.getBoundingClientRect();
      return { gap: box.top - choices.bottom, width: box.width, available: choices.width };
    });
    expect(available).toBeGreaterThan(0);
    expect(gap).toBeGreaterThanOrEqual(24);
    expect(width).toBeCloseTo(available, 0);
  }).toPass({ timeout: 5_000 });
}

async function submit(page: Page, fileName: string, note: string) {
  await page.getByRole('checkbox', { name: new RegExp(fileName, 'i') }).check();
  await page.getByRole('spinbutton', { name: 'Quantity' }).fill('2');
  await page.getByRole('radio', { name: 'Special request' }).check();
  await page.getByLabel('Describe your material or color').fill('Sage PLA');
  await page.getByLabel('Notes', { exact: true }).fill(note);
  const response = page.waitForResponse((reply) => reply.url().endsWith('/api/requests') &&
    reply.request().method() === 'POST');
  await page.getByRole('button', { name: 'Submit print request' }).click();
  const result = await response;
  expect(result.status()).toBe(201);
  const body = await result.json() as { request: { id: string } };
  await expect(page.getByRole('link', { name: 'Track this print' })).toHaveAttribute('href', `/requests#request-${body.request.id}`);
  return body.request.id;
}

async function createRequesterContext(browser: Browser, mobile: boolean) {
  return browser.newContext({
    baseURL,
    viewport: { width: mobile ? 390 : 1365, height: mobile ? 844 : 900 },
    isMobile: mobile,
    hasTouch: mobile,
    permissions: ['clipboard-read', 'clipboard-write'],
    acceptDownloads: true,
  });
}

test('a flat two-color model fits beside the entire request on a laptop and stacks on mobile', async ({ page }, testInfo) => {
  await signIn(page, 'syntheticrequester');
  const mask = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 640;
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = 'rgb(1,160,0)';
    ctx.fillRect(40, 170, 560, 300);
    ctx.fillStyle = 'rgb(2,160,0)';
    ctx.fillRect(100, 220, 200, 200);
    return canvas.toDataURL().split(',')[1];
  });
  await page.route('**/api/catalog/assets/*/print-preview?*', route => route.fulfill({ json: {
    mask, view: 'top', palette: [{ label: 'Color 1', hex: '#950051' }, { label: 'Color 2', hex: '#61C680' }],
  } }));
  await openOverview(page);
  await page.getByRole('button', { name: 'Use this part' }).click();
  const form = page.getByRole('region', { name: 'Request this print' });
  const canvas = form.getByRole('img', { name: /in your chosen colors/ });
  await expect(canvas).toHaveAttribute('height', '300');
  await expect(form.getByRole('group', { name: 'Request summary' })).toHaveCount(0);
  await form.getByRole('button', { name: 'Increase quantity' }).click();
  await form.getByText('Fine', { exact: true }).click();
  const submit = form.getByRole('button', { name: 'Submit print request' });
  for (const width of [1365, 390, 320]) {
    await page.setViewportSize({ width, height: 768 });
    await page.evaluate(() => window.scrollTo(0, 0));
    await expect(submit).toBeInViewport({ ratio: 1 });
    await expect(form.getByRole('spinbutton', { name: 'Quantity' })).toHaveValue('2');
    await expect(form.getByRole('radio', { name: 'Fine', exact: true })).toBeChecked();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    const picture = await canvas.boundingBox();
    const notes = await form.getByLabel('Notes', { exact: true }).boundingBox();
    if (width > 760) expect(notes!.x).toBeGreaterThan(picture!.x + picture!.width);
    else expect(notes!.y).toBeGreaterThan(picture!.y + picture!.height);
    await page.screenshot({ path: testInfo.outputPath(`request-layout-${width}.png`) });
  }
});

test('frames the poster and keeps it usable when WebGL is unavailable', async ({ page }) => {
  await page.addInitScript(() => {
    const original = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, ...args: Parameters<typeof original>) {
      return args[0] === 'webgl2' ? null : original.apply(this, args);
    } as typeof original;
  });
  const geometry: string[] = [];
  page.on('request', request => {
    if (request.headers().accept === colorMeshMediaType) geometry.push(request.url());
  });
  await signIn(page, 'syntheticrequester');
  await openProject(page);
  await page.getByRole('tab', { name: 'Overview' }).click();
  const preview = page.getByRole('region', { name: 'Project preview' });
  const poster = preview.getByRole('img');
  for (const width of [1060, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await expect.poll(() => poster.evaluate((image: HTMLImageElement) => {
      const frame = image.parentElement!;
      return image.naturalWidth > 0 && image.clientWidth <= frame.clientWidth &&
        image.clientHeight <= frame.clientHeight && getComputedStyle(image).objectFit === 'contain';
    })).toBe(true);
  }
  expect(geometry).toHaveLength(0);
  await preview.getByRole('button', { name: 'View in 3D' }).click();
  await expect(preview.getByRole('alert')).toContainText('WebGL', { timeout: 15_000 });
  expect(geometry).toHaveLength(1);
  await expect(poster).toBeVisible();
  await expect(preview.locator('canvas')).toHaveCount(0);
  await preview.getByRole('button', { name: 'Show image' }).click();
  await expect(preview.getByRole('alert')).toHaveCount(0);
});

for (const mobile of [false, true]) {
  test(`${mobile ? 'mobile' : 'desktop'} household browser journey`, async ({ browser }, testInfo) => {
    const suffix = `${mobile ? 'mobile' : 'desktop'}-${Date.now()}`;
    const requester = await createRequesterContext(browser, mobile);
    const operator = await browser.newContext({
      baseURL,
      viewport: { width: mobile ? 390 : 1365, height: mobile ? 844 : 900 },
      isMobile: mobile, hasTouch: mobile,
    });
    try {
      const page = await requester.newPage();
      await signIn(page, 'syntheticrequester');
      await expect(page.getByRole('link', { name: 'Requests', exact: true })).toBeVisible();
      await openProject(page);
      const fileRow = page.locator('.request-file-option').filter({ hasText: 'part 01.stl' });
      await fileRow.getByRole('button', { name: 'Copy file path' }).click();
      await expect(fileRow.getByText('file path copied.')).toBeVisible();
      expect(await page.evaluate(() => navigator.clipboard.readText())).toContain('part 01.stl');

      const downloadEvent = page.waitForEvent('download');
      await fileRow.getByRole('link', { name: 'Download', exact: true }).click();
      const download = await downloadEvent;
      expect(download.suggestedFilename()).toBe('part 01.stl');
      expect(await readFile(await download.path()!, 'utf8')).toContain('solid tray');

      const first = await submit(page, 'part 01.stl', `queue first ${suffix}`);
      await page.getByRole('link', { name: 'Requests', exact: true }).click();
      await expect(page.locator(`#request-${first}`)).toBeVisible();
      await openProject(page);
      const second = await submit(page, 'part 02.stl', `queue second ${suffix}`);
      await openProject(page);
      const declined = await submit(page, 'part 01.stl', `decline ${suffix}`);
      await openProject(page);
      const canceled = await submit(page, 'part 02.stl', `cancel ${suffix}`);
      await page.getByRole('link', { name: 'Requests', exact: true }).click();
      const canceledCard = page.locator(`#request-${canceled}`);
      await canceledCard.getByRole('button', { name: 'Cancel request' }).click();
      await canceledCard.getByRole('button', { name: 'Confirm cancel' }).click();
      await expect(canceledCard.getByText('Canceled', { exact: true })).toBeVisible();

      const operatorPage = await operator.newPage();
      await signIn(operatorPage, 'syntheticoperator');
      await operatorPage.getByRole('link', { name: 'Queue', exact: true }).click();
      const firstCard = operatorPage.locator(`#request-${first}`);
      const secondCard = operatorPage.locator(`#request-${second}`);
      const declinedCard = operatorPage.locator(`#request-${declined}`);
      await expect(firstCard.locator('.job-note')).toContainText(`queue first ${suffix}`);
      await firstCard.getByRole('button', { name: 'Add note' }).click();
      await firstCard.getByLabel('Operator note').fill('Ready for slicing');
      await firstCard.getByRole('button', { name: 'Approve and queue' }).click();
      await expect(firstCard.getByText('Queued', { exact: true })).toBeVisible();
      await secondCard.getByRole('button', { name: 'Approve and queue' }).click();
      await expect(secondCard.getByText('Queued', { exact: true })).toBeVisible();
      await declinedCard.getByRole('button', { name: 'Decline' }).click();
      await declinedCard.getByRole('button', { name: 'Confirm decline' }).click();
      await operatorPage.getByRole('button', { name: 'History', exact: true }).click();
      await expect(declinedCard.getByText('Declined', { exact: true })).toBeVisible();
      await operatorPage.getByRole('button', { name: 'Active work' }).click();

      await secondCard.getByRole('button', { name: `Move Desk Tray ${second.slice(0, 8)} earlier` }).click();
      await expect(secondCard.getByRole('button', { name: 'Choose next' })).toBeDisabled();
      await operatorPage.getByRole('button', { name: 'Save queue order' }).click();
      await expect(operatorPage.getByText('Queue order saved.')).toBeVisible();
      const order = await operator.request.get(new URL('/api/requests/queue', baseURL).href);
      expect(order.status()).toBe(200);
      const queue = await order.json() as { items: Array<{ id: string }> };
      const secondPosition = queue.items.findIndex((item) => item.id === second);
      const firstPosition = queue.items.findIndex((item) => item.id === first);
      expect(firstPosition).toBeGreaterThanOrEqual(0);
      expect(secondPosition).toBeGreaterThanOrEqual(0);
      expect(secondPosition).toBeLessThan(firstPosition);
      await secondCard.getByRole('button', { name: 'Choose next' }).click();
      await expect(secondCard.getByRole('button', { name: 'Mark printing' })).toBeVisible();
      await secondCard.getByRole('button', { name: 'Mark printing' }).click();
      await expect(secondCard.getByText('Printing', { exact: true })).toBeVisible();
      await secondCard.getByLabel('Operator note').fill('Fixture filament ran out');
      await secondCard.getByRole('button', { name: 'Record failure' }).click();
      await secondCard.getByRole('button', { name: 'Confirm fail' }).click();
      await expect(operatorPage.getByRole('region', { name: 'Needs attention' }).locator(`#request-${second}`)).toBeVisible();
      await secondCard.getByRole('button', { name: 'Retry print' }).click();
      await secondCard.getByRole('button', { name: 'Choose next' }).click();
      await secondCard.getByRole('button', { name: 'Mark printing' }).click();
      await secondCard.getByRole('button', { name: 'Mark completed' }).click();
      await secondCard.getByRole('button', { name: 'Confirm complete' }).click();
      await operatorPage.getByRole('button', { name: 'History', exact: true }).click();
      await expect(secondCard.getByText('Completed', { exact: true })).toBeVisible();

      await page.getByRole('button', { name: 'Refresh' }).click();
      const finishedCard = page.locator(`#request-${second}`);
      await expect(finishedCard.getByText('Completed', { exact: true })).toBeVisible();
      await finishedCard.getByRole('button', { name: 'Files 1' }).click();
      const selectedDownload = finishedCard.getByRole('link', { name: 'Download version' });
      await expect(selectedDownload).toHaveAttribute('href', /versionId=/);
      const exactHref = await selectedDownload.getAttribute('href');
      const exactVersion = await requester.request.get(new URL(exactHref!, baseURL).href);
      expect(exactVersion.status()).toBe(200);
      expect(await exactVersion.text()).toContain('solid tray');
      await finishedCard.getByRole('button', { name: 'Request history' }).click();
      await expect(finishedCard.getByText(/failed · Unassigned.*Fixture filament ran out/)).toBeVisible();
      await expect(finishedCard.getByText(/completed · Unassigned/)).toBeVisible();
      await expect(finishedCard.getByText('by syntheticoperator').last()).toBeVisible();
      await expect(page.locator(`#request-${declined}`)
        .getByText('Declined', { exact: true })).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      expect(await operatorPage.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      await page.screenshot({ path: testInfo.outputPath('requester.png') });
      await operatorPage.screenshot({ path: testInfo.outputPath('operator.png') });
    } finally {
      await requester.close();
      await operator.close();
    }
  });
}

test('missing managed bytes fail exact download without substituting a file', async ({ browser }, testInfo) => {
  const { managed: resolvedRoot, fixture } = await syntheticStorage();
  const expected = [
    'solid tray two', 'facet normal 0 0 1', 'outer loop',
    'vertex 0 0 0', 'vertex 10 0 0', 'vertex 0 10 0',
    'endloop', 'endfacet', 'endsolid tray two', '',
  ].join('\n');
  const staged = join(fixture, 'held-synthetic-part.stl');
  const requester = await createRequesterContext(browser, false);
  let original = '';
  let moved = false;
  try {
    const page = await requester.newPage();
    await signIn(page, 'syntheticrequester');
    await openProject(page);
    const fileRow = page.locator('.request-file-option').filter({ hasText: 'part 02.stl' });
    await fileRow.getByRole('button', { name: 'Copy file path' }).click();
    await expect(fileRow.getByText('file path copied.')).toBeVisible();
    const clientPath = await page.evaluate(() => navigator.clipboard.readText());
    expect(clientPath).toMatch(/^\/synthetic-managed\/.+\/part 02\.stl$/);
    original = join(resolvedRoot, clientPath.slice('/synthetic-managed/'.length));
    const info = await lstat(original);
    if (relative(resolvedRoot, original).startsWith('..') || await realpath(original) !== original ||
      !info.isFile() || await readFile(original, 'utf8') !== expected) {
      throw new Error('Refusing to move a file that is not the generated test STL');
    }
    const id = await submit(page, 'part 02.stl', `source unavailable ${Date.now()}`);
    const details = await (await requester.request.get(`/api/requests/${id}`)).json() as {
      request: { selected: Array<{ assetId: string; versionId: string }> };
    };
    const selected = details.request.selected[0];
    await rename(original, staged);
    moved = true;
    await page.getByRole('link', { name: 'Requests', exact: true }).click();
    const card = page.locator(`#request-${id}`);
    await card.getByRole('button', { name: 'Files 1' }).click();
    const link = card.getByRole('link', { name: 'Download version' });
    await expect(link).toHaveAttribute('href', `/api/catalog/assets/${selected.assetId}/download?versionId=${selected.versionId}`);
    const version = (await link.getAttribute('href'))!;
    await expect.poll(async () => (await requester.request.get(version)).status()).toBe(410);
    await page.screenshot({ path: testInfo.outputPath('source-unavailable.png') });

    await rename(staged, original);
    moved = false;
    await page.getByRole('button', { name: 'Refresh' }).click();
    await expect(card.getByRole('link', { name: 'Download version' })).toBeVisible();
    await expect.poll(async () => {
      const response = await requester.request.get(version);
      return response.ok() ? response.text() : `HTTP ${response.status()}`;
    }).toBe(expected);
  } finally {
    if (moved) {
      await rename(staged, original);
    }
    await requester.close();
  }
});
