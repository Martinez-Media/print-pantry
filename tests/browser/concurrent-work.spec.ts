import { randomUUID } from 'node:crypto';
import { expect } from '@playwright/test';
import type { CatalogProjectDetail, PrintRequestDetail, PrintSettings, RequesterWork } from '@print-pantry/contracts';
import { chooseFiles, login, openProject, read, signIn, test } from './household';

test.setTimeout(90_000);

test('a lost response replays one print and a stale confirmation cannot complete its retry', async ({ page, operator }) => {
  await signIn(page, 'syntheticrequester');
  await chooseFiles(page);
  await page.getByRole('checkbox', { name: /part 01\.stl/i }).check();
  const note = `Lost response ${randomUUID()}`;
  await page.getByLabel('Notes', { exact: true }).fill(note);
  const submit = page.getByRole('button', { name: 'Submit print request' });
  const settings = () => read<PrintSettings>(operator, 'print-settings');
  const before = await settings();
  let id = '';
  // Let the real transaction commit, then lose only its response.
  await page.route('**/api/requests', async route => {
    const committed = await route.fetch();
    expect(committed.status()).toBe(201);
    id = (await committed.json()).request.id;
    await route.abort('failed');
  }, { times: 1 });
  await submit.click();
  await expect(page.getByRole('alert')).toContainText('Could not submit this request');
  const replay = page.waitForResponse('**/api/requests');
  await submit.click();
  expect((await replay).status()).toBe(200);
  await expect(page.getByRole('link', { name: 'Track this print' })).toHaveAttribute('href', `/requests#request-${id}`);
  const mine = await read<RequesterWork>(page, 'requests/mine');
  expect(mine.active.filter(item => item.notes === note).map(item => item.id)).toEqual([id]);
  expect((await settings()).revision).toBe(before.revision + 1);

  await operator.getByRole('link', { name: 'Queue', exact: true }).click();
  const card = operator.locator(`#request-${id}`);
  const click = (name: string) => card.getByRole('button', { name, exact: true }).click();
  const detail = async () => (await read<{ request: PrintRequestDetail }>(page, `requests/${id}`)).request;
  await click('Approve and queue');
  await click('Choose next');
  await click('Mark printing');
  await expect(card.getByText('Printing', { exact: true })).toBeVisible();
  const first = (await detail()).activeAttemptId;
  expect(first).toBeTruthy();

  const stale = await operator.context().newPage();
  await stale.goto('/queue');
  const oldCard = stale.locator(`#request-${id}`);
  await oldCard.getByRole('button', { name: 'Mark completed' }).click();
  await card.getByLabel('Operator note').fill('Out of filament');
  await click('Record failure');
  await click('Confirm fail');
  await click('Retry print');
  await click('Choose next');
  await click('Mark printing');
  await expect(card.getByText('Printing', { exact: true })).toBeVisible();
  const replacement = (await detail()).activeAttemptId;
  expect(replacement).toBeTruthy();
  expect(replacement).not.toBe(first);
  const rejected = stale.waitForResponse(`**/api/requests/${id}`);
  const refreshed = stale.waitForResponse('**/api/requests/work');
  await oldCard.getByRole('button', { name: 'Confirm complete' }).click();
  expect((await rejected).status()).toBe(409);
  expect((await refreshed).status()).toBe(200);
  await expect(oldCard.getByRole('button', { name: 'Confirm complete' })).toHaveCount(0);
  expect(await detail()).toMatchObject({ status: 'printing', activeAttemptId: replacement });
  await click('Mark completed');
  await click('Confirm complete');
  await expect(card).toHaveCount(0);
  expect((await detail()).attempts).toMatchObject([
    { id: first, status: 'failed', reason: 'Out of filament' }, { id: replacement, status: 'completed' },
  ]);
});

test('two editors preserve the winning metadata and require explicit reconciliation', async ({ page, operator }) => {
  const winner = `Published designer ${randomUUID()}`;
  const license = `Fixture ${randomUUID()}`;
  await signIn(page, 'syntheticoperator');
  for (const editor of [page, operator]) {
    await openProject(editor, 'Cable Clip');
    await editor.getByRole('tab', { name: 'Manage' }).click();
    await expect(editor.getByRole('heading', { name: 'Project details' })).toBeVisible();
  }
  const designer = page.getByLabel('Designer', { exact: true });
  const save = page.getByRole('button', { name: 'Save metadata' });
  await designer.fill('Older draft');
  await operator.getByLabel('Designer', { exact: true }).fill(winner);
  await operator.getByRole('button', { name: 'Save metadata' }).click();
  await expect(operator.getByText('Project metadata saved.')).toBeVisible();
  await save.click();
  await expect(page.getByRole('alert')).toContainText('metadata changed');
  await expect(designer).toHaveValue('Older draft');
  await expect(save).toBeDisabled();
  await page.getByRole('button', { name: 'Discard draft and reload metadata' }).click();
  await expect(designer).toHaveValue(winner);
  await page.getByLabel('License', { exact: true }).fill(license);
  await save.click();
  await expect(page.getByText('Project metadata saved.')).toBeVisible();
  await operator.reload();
  await expect(operator.getByRole('tab', { name: 'Manage', selected: true })).toBeVisible();
  await expect(operator.getByLabel('Designer', { exact: true })).toHaveValue(winner);
  await expect(operator.getByLabel('License', { exact: true })).toHaveValue(license);
});

test('a restricted requester must review changed recommended files and palette before printing', async ({ page, operator }) => {
  await openProject(operator, 'Cable Clip');
  const id = new URL(operator.url()).pathname.split('/').at(-1);
  const { project } = await read<{ project: CatalogProjectDetail }>(operator, `catalog/projects/${id}`);
  const mesh = project.files.find(file => file.fileType === 'mesh')!;
  const settings = () => read<PrintSettings>(operator, 'print-settings');
  const suffix = randomUUID().slice(0, 8);
  const palette = { material: 'PLA', color: `Jade ${suffix}`, hex: '#337755', available: true };
  const newColor = `Pine ${suffix}`;
  const newName = `Clip pair ${suffix}`;
  const created = await operator.request.post('/api/swatches', { data: { ...palette, expectedRevision: (await settings()).revision } });
  expect(created.status()).toBe(200);
  const swatch = (await settings()).swatches.find(item => item.color === palette.color)!;
  const options = `/api/projects/${id}/print-options`;
  const choice = { name: `Clip set ${suffix}`, isDefault: true, selected: [{ assetId: mesh.id, versionId: mesh.versionId, count: 1 }] };
  const added = await operator.request.post(options, { data: { ...choice, expectedRevision: (await settings()).revision } });
  expect(added.status()).toBe(200);
  const option = (await added.json()).option;
  await signIn(page, 'syntheticguest');
  await openProject(page, 'Cable Clip');
  await page.getByRole('tab', { name: 'Request' }).click();
  const select = page.getByLabel('Print option', { exact: true });
  await expect(select).toHaveValue(option.id);
  await expect(page.getByRole('link', { name: 'Download' })).toHaveCount(0);
  expect((await page.request.get(mesh.downloadUrl!)).status()).toBe(403);
  const previous = await read<RequesterWork>(page, 'requests/mine');
  const color = page.getByRole('button', { name: /Color 1/ });
  await color.click();
  await page.getByRole('button', { name: `PLA · ${palette.color}` }).click();
  await page.getByRole('combobox', { name: 'Detail' }).selectOption('fine');
  const changed = await operator.request.put(`${options}/${option.id}`, { data: {
    ...choice, name: newName, selected: [{ ...choice.selected[0], count: 2 }], expectedRevision: (await settings()).revision,
  } });
  expect(changed.status()).toBe(200);
  const submit = page.getByRole('button', { name: 'Submit print request' });
  await submit.click();
  await expect(page.getByText(/Print option changed/)).toBeVisible();
  await expect(submit).toBeDisabled();
  await select.selectOption({ label: `${newName} (recommended)` });
  const recolored = await operator.request.put(`/api/swatches/${swatch.id}`, { data: {
    ...palette, color: newColor, expectedRevision: (await settings()).revision,
  } });
  expect(recolored.status()).toBe(200);
  await submit.click();
  await expect(page.getByText(/Swatch changed/)).toBeVisible();
  await expect(submit).toBeDisabled();
  expect(await read<RequesterWork>(page, 'requests/mine')).toEqual(previous);
  await select.selectOption({ label: `${newName} (recommended)` });
  await expect(page.getByText(/The palette changed/)).toBeVisible();
  await color.click();
  const pine = page.getByRole('button', { name: `PLA · ${newColor}` });
  await expect(pine).toHaveAttribute('aria-pressed', 'false');
  await pine.click();
  const submitted = page.waitForResponse('**/api/requests');
  await submit.click();
  const result = await submitted;
  expect(result.status()).toBe(201);
  const request = (await result.json()).request;
  expect(request).toMatchObject({ optionName: newName, detail: 'fine', selected: [], requestedColors: [{ hex: palette.hex }] });
  const saved = await read<{ request: PrintRequestDetail }>(operator, `requests/${request.id}`);
  expect(saved.request.selected).toMatchObject([{ versionId: mesh.versionId, count: 2, colors: [{ swatch: { color: newColor } }] }]);
});

test('a conflicting printer edit stays blocked until the operator discards the stale draft', async ({ page, operator }) => {
  const name = `Fixture printer ${randomUUID()}`;
  const reviewed = `Reviewed ${name}`;
  await signIn(page, 'syntheticoperator');
  await operator.getByRole('link', { name: 'Settings', exact: true }).click();
  const create = operator.getByRole('group', { name: 'New printer' });
  await create.getByLabel('Printer name').fill(name);
  await create.getByRole('button', { name: 'Add printer' }).click();
  await operator.getByRole('region', { name }).getByText('Edit printer').click();
  const original = operator.getByRole('group', { name, exact: true });
  await expect(original).toBeVisible();
  await page.getByRole('link', { name: 'Settings', exact: true }).click();
  await page.getByRole('region', { name }).getByText('Edit printer').click();
  const draft = page.getByRole('group', { name, exact: true });
  await draft.getByLabel('Printer name').fill('Stale name');
  await original.getByLabel('Printer name').fill(reviewed);
  await original.getByRole('button', { name: 'Save printer' }).click();
  await expect(operator.getByRole('group', { name: reviewed })).toBeVisible();
  await draft.getByRole('button', { name: 'Save printer' }).click();
  const conflict = page.getByRole('group', { name: reviewed });
  await expect(conflict.getByLabel('Printer name')).toHaveValue('Stale name');
  await expect(conflict.getByRole('button', { name: 'Save printer' })).toBeDisabled();
  await page.getByRole('button', { name: 'Discard draft and load latest' }).click();
  await expect(conflict.getByLabel('Printer name')).toHaveValue(reviewed);
  await conflict.getByLabel('Available').uncheck();
  await conflict.getByRole('button', { name: 'Save printer' }).click();
  await expect(page.getByText('Saved.', { exact: true })).toBeVisible();
  expect((await read<PrintSettings>(operator, 'print-settings')).printers).toContainEqual(
    expect.objectContaining({ name: reviewed, available: false }));
  const printer = page.getByRole('region', { name: reviewed });
  await printer.getByRole('button', { name: 'Delete printer' }).click();
  await printer.getByRole('button', { name: 'Confirm deletion' }).click();
  await expect(printer).toHaveCount(0);
  expect((await read<PrintSettings>(operator, 'print-settings')).printers.map(p => p.name)).not.toContain(reviewed);
});

test('a reordered second page restarts the catalog, and sign-out clears filters without a reload', async ({ page, operator }) => {
  await page.setViewportSize({ width: 390, height: 780 });
  await signIn(page, 'syntheticrequester');
  const search = page.getByRole('textbox', { name: 'Search projects' });
  await search.fill('Boundary');
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  await expect(page.getByText('12 of 13', { exact: true })).toBeVisible();
  const cards = page.getByRole('link', { name: /^Open Boundary / });
  const restoring = await cards.first().getAttribute('aria-label') === 'Open Boundary 00 · Available';
  await openProject(operator, restoring ? 'Boundary 00' : 'Boundary 13');
  await operator.getByRole('tab', { name: 'Manage' }).click();
  await operator.getByLabel('English display title').fill(restoring ? '' : 'Boundary 00');
  await operator.getByRole('button', { name: 'Save metadata' }).click();
  await expect(operator.getByText('Project metadata saved.')).toBeVisible();
  await cards.last().scrollIntoViewIfNeeded();
  await expect(cards.first()).toHaveAccessibleName(restoring ? 'Open Boundary 01 · Available' : 'Open Boundary 00 · Available');
  await cards.last().scrollIntoViewIfNeeded();
  await expect(page.getByText('All 13 projects loaded')).toBeVisible();
  await expect(cards).toHaveCount(13);
  expect(await cards.evaluateAll(nodes => nodes.map(node => node.getAttribute('aria-label'))))
    .toEqual(Array.from({ length: 13 }, (_, i) => `Open Boundary ${String(restoring ? i + 1 : i).padStart(2, '0')} · Available`));
  await page.getByRole('button', { name: 'Sign out' }).click();
  await login(page, 'syntheticguest');
  await expect(search).toHaveValue('');
  await expect(page.getByText(/^12 of \d+$/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Clear filters' })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Settings' })).toHaveCount(0);
});
