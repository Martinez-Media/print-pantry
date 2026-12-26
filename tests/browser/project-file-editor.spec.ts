import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, type Locator, type Page } from '@playwright/test';
import type { ProjectEdits } from '@print-pantry/contracts';
import { fixtureZip } from '../../apps/api/src/import-fixture';
import { openProject, read, signIn, syntheticStorage, test } from './household';

test.setTimeout(90_000);

async function download(page: Page, link: Locator) {
  const event = page.waitForEvent('download');
  await link.click();
  return readFile(await (await event).path());
}

test('private saves, publication and discard preserve the original and earlier file versions', async ({ operator, page }, testInfo) => {
  await signIn(page, 'syntheticrequester');
  await openProject(operator, 'Boundary 07');
  const id = new URL(operator.url()).pathname.split('/').at(-1)!;
  const path = `catalog/projects/${id}/edits`;
  const history = () => read<ProjectEdits>(operator, path);
  const editor = operator.getByRole('region', { name: 'Project file editor' });
  const button = (name: string) => editor.getByRole('button', { name, exact: true });
  const select = (name: string, buffer: Buffer) => editor.getByLabel('STL or 3MF file')
    .setInputFiles({ name, buffer, mimeType: 'application/octet-stream' });
  const save = button('Save private draft');
  const source = (user: Page) => user.getByRole('region', { name: 'Request this print' });
  const tab = (name: string) => operator.getByRole('tab', { name, exact: true }).click();
  await tab('Manage');
  await operator.getByRole('button', { name: 'Edit metadata' }).click();
  await operator.getByLabel('Designer', { exact: true }).fill('Unsaved designer');
  await tab('Request');
  await source(operator).getByLabel('Print option', { exact: true }).selectOption('files');
  const originalRow = source(operator).locator('.request-file-option').filter({ has: operator.getByText('sample.stl', { exact: true }) });
  const original = originalRow.getByRole('checkbox');
  await original.check();
  const notes = source(operator).getByRole('textbox', { name: 'Notes', exact: true });
  await notes.fill('Keep my choices');
  const originalLink = originalRow.getByRole('link', { name: 'Download', exact: true });
  const before = await download(operator, originalLink);
  const bytes = Buffer.from('solid part\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid part');
  expect(before.equals(bytes)).toBe(false);
  await tab('Workspace');
  await button('Add or manage files').click();
  await select('sample.stl', bytes);
  // Drop the first response after the real upload commits.
  await operator.route('**/edits?*', async route => {
    expect((await route.fetch()).status()).toBe(200);
    await route.abort();
  }, { times: 1 });
  await save.click();
  await expect(editor.getByRole('alert')).toBeVisible();
  await save.click();
  await expect(editor.getByText('Proposed name: sample (edit 1).stl')).toBeVisible();
  const { edits } = await history();
  expect(edits).toHaveLength(1);
  const [first] = edits;
  expect(await download(operator, editor.getByRole('link'))).toEqual(bytes);
  await openProject(page, 'Boundary 07');
  await expect(page.getByRole('button', { name: 'Add or manage files' })).toHaveCount(0);
  expect((await page.request.get(`/api/${path}`)).status()).toBe(403);
  expect((await page.request.get(first.downloadUrl)).status()).toBe(403);
  await page.getByRole('tab', { name: 'Request' }).click();
  await source(page).getByLabel('Print option', { exact: true }).selectOption('files');
  await expect(source(page).locator('.request-file-option')).toHaveCount(1);

  await button('Publish').click();
  const confirm = button('Confirm publication');
  await expect(confirm).toBeVisible();
  await expect(editor).toContainText('restore the original import');
  for (const width of [1365, 390]) {
    await operator.setViewportSize({ width, height: 844 });
    await expect(editor.getByText('Original: sample.stl')).toBeVisible();
    expect(await editor.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth)).toBe(true);
    await editor.screenshot({ path: testInfo.outputPath(`publish-${width}.png`) });
  }
  await confirm.click();
  await expect(editor.getByText('Published variants (1)')).toBeVisible();
  await tab('Request');
  await expect(source(operator).getByRole('checkbox', { name: first.publishedName })).not.toBeChecked();
  await expect(original).toBeChecked();
  await expect(notes).toHaveValue('Keep my choices');
  await tab('Manage');
  await expect(operator.getByLabel('Designer', { exact: true })).toHaveValue('Unsaved designer');
  await page.reload();
  await source(page).getByLabel('Print option', { exact: true }).selectOption('files');
  const newFile = source(page).locator('.request-file-option').filter({ hasText: first.publishedName });
  expect(await download(page, newFile.getByRole('link', { name: 'Download' }))).toEqual(bytes);

  const second = Buffer.from(bytes.toString().replace('vertex 1', 'vertex 2'));
  await tab('Workspace');
  await select('sample.stl', second);
  await save.click();
  await expect(editor.getByText('Proposed name: sample (edit 2).stl')).toBeVisible();
  // Return an older metadata read after a newer file list has been selected.
  const captured = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const detail = `**/api/catalog/projects/${id}`;
  let holdNextRead = true;
  await operator.route(detail, async route => {
    if (!holdNextRead || route.request().method() !== 'GET') return route.continue();
    holdNextRead = false;
    const response = await route.fetch();
    captured.resolve();
    await release.promise;
    await route.fulfill({ response });
  });
  await tab('Manage');
  await operator.getByRole('button', { name: 'Save metadata' }).click();
  await captured.promise;
  await tab('Workspace');
  await button('Publish').click();
  await confirm.click();
  await expect(editor.getByText('Published variants (2)')).toBeVisible();
  await tab('Request');
  const added = source(operator).getByRole('checkbox', { name: 'sample (edit 2).stl' });
  await added.check();
  release.resolve();
  await tab('Manage');
  await expect(operator.getByText('Project metadata saved.')).toBeVisible();
  await tab('Request');
  await expect(added).toBeChecked();
  await expect(original).toBeChecked();
  const variants = (await history()).edits;
  await tab('Workspace');
  for (const [index, variant] of variants.entries()) {
    const link = editor.getByRole('link', { name: `Download ${variant.publishedName}` });
    await expect(link).toHaveAttribute('href', `/api/catalog/assets/${variant.assetId}/download?versionId=${variant.versionId}`);
    expect(await download(operator, link)).toEqual(index === 0 ? second : bytes);
  }
  const model = fixtureZip([
    { name: '[Content_Types].xml', bytes: Buffer.from('<Types/>') },
    { name: '3D/3dmodel.model', bytes: Buffer.from('<model/>') },
  ]);
  await select(`${'a'.repeat(140)}.3mf`, model);
  await save.click();
  await button('Discard').click();
  await expect(editor).toContainText('stays in storage');
  const [draft] = (await history()).edits;
  expect(await editor.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await editor.screenshot({ path: testInfo.outputPath('discard-mobile.png') });
  await button('Confirm discard').click();
  await expect(editor.getByRole('status')).toContainText('Discarded');
  expect((await history()).edits).toEqual(variants);
  expect((await operator.request.get(draft.downloadUrl)).status()).toBe(404);
  const { fixture } = await syntheticStorage();
  expect(await readFile(join(fixture, 'intake', 'project-edits', id, draft.id, 'original'))).toEqual(model);
  await tab('Request');
  expect(await download(operator, originalLink)).toEqual(before);
});
