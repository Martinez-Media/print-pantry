import { readFile, realpath, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { expect } from '@playwright/test';
import type { ProjectEdits } from '@print-pantry/contracts';
import { openProject, read, signIn, syntheticStorage, test } from './household';

test('Manage shows the editable details, linked sources and print sets without nested navigation', async ({ operator }, testInfo) => {
  await openProject(operator, 'Boundary 08');
  await operator.getByRole('tab', { name: 'Manage' }).click();
  const panel = operator.getByRole('tabpanel', { name: 'Manage' });
  await expect(panel.getByRole('button', { name: 'Save metadata' })).toBeDisabled();
  await expect(panel.getByRole('heading', { name: 'Source links' })).toBeVisible();
  await panel.getByLabel('New source URL').fill('https://www.printables.com/model/12345');
  await panel.getByRole('button', { name: 'Add source' }).click();
  await panel.getByRole('checkbox', { name: /printables\.com/ }).check();
  await panel.getByRole('button', { name: 'Approve selected links (1)' }).click();
  await expect(panel.getByRole('link', { name: 'https://www.printables.com/model/12345', exact: true })).toBeVisible();
  await panel.getByLabel('Option name').fill('Full set');
  await panel.getByLabel('Recommended set').check();
  await panel.getByRole('checkbox', { name: /sample\.stl/ }).check();
  await panel.getByLabel('Count for sample.stl').fill('2');
  await panel.getByRole('button', { name: 'Save print option' }).click();
  await expect(panel.getByRole('button', { name: 'Edit Full set' })).toBeVisible();
  await operator.reload();
  await expect(panel.getByText('Recommended', { exact: true })).toBeVisible();
  await expect(panel.getByText(/sample\.stl × 2/)).toBeVisible();
  await expect(panel.getByRole('link', { name: 'https://www.printables.com/model/12345', exact: true })).toBeVisible();
  await panel.getByRole('button', { name: 'Edit Full set' }).click();
  await expect(panel.getByLabel('Count for sample.stl')).toHaveValue('2');
  for (const width of [1365, 390, 320]) {
    await operator.setViewportSize({ width, height: 860 });
    await expect(panel.locator('.option-thumb img')).toBeVisible();
    expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth)).toBe(true);
    await panel.screenshot({ path: testInfo.outputPath(`manage-${width}.png`) });
  }
});

test('an operator reviews local changes, saves selected files and publishes a project snapshot', async ({ operator, page }, testInfo) => {
  test.setTimeout(100_000);
  const { fixture } = await syntheticStorage();
  await openProject(operator, 'Boundary 09');
  const id = new URL(operator.url()).pathname.split('/').at(-1)!;
  await operator.getByRole('tab', { name: 'Workspace' }).click();
  const panel = operator.getByRole('region', { name: 'Working folder' });
  const click = (name: string) => panel.getByRole('button', { name, exact: true }).click();
  await click('Create workspace');
  await expect(panel).toContainText('Shift+Command+G');
  const path = panel.getByLabel('sample.stl path', { exact: true });
  await expect(path).toHaveValue(new RegExp(`^/Volumes/Synthetic Work/project-${id}-[a-f0-9-]+/sample\\.stl$`));
  const folder = basename(await panel.getByLabel('working folder path', { exact: true }).inputValue());
  const working = join(fixture, 'working', folder, 'sample.stl');
  expect(await realpath(working)).toBe(working);
  const download = await panel.getByRole('link', { name: 'Download original' }).getAttribute('href');
  expect(download).toMatch(/^\/api\/catalog\/assets\/[a-f0-9-]+\/download\?versionId=/);
  const original = await (await operator.request.get(download!)).body();
  expect(await readFile(working)).toEqual(original);
  for (const width of [1365, 390]) {
    await operator.setViewportSize({ width, height: 844 });
    expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth)).toBe(true);
    await panel.screenshot({ path: testInfo.outputPath(`working-folder-${width}.png`) });
  }
  const edited = Buffer.from(original.toString().replace('vertex 10', 'vertex 12'));
  expect(edited.equals(original)).toBe(false);
  await writeFile(working, edited);
  await signIn(page, 'syntheticrequester');
  await openProject(page, 'Boundary 09');
  await expect(page.getByRole('tab', { name: 'Workspace' })).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Working folder' })).toHaveCount(0);
  expect((await page.request.get(`/api/catalog/projects/${id}/workspace`)).status()).toBe(403);
  await writeFile(join(fixture, 'working', folder, 'README'), 'Not ready');
  await click('Refresh changes');
  await panel.getByRole('checkbox', { name: /modified sample\.stl/i }).check();
  await expect(panel.getByRole('checkbox', { name: /added README/i })).not.toBeChecked();
  const history = () => read<ProjectEdits>(operator, `catalog/projects/${id}/edits`);
  expect((await history()).snapshots).toHaveLength(0);
  for (const width of [1365, 390, 320]) {
    await operator.setViewportSize({ width, height: 844 });
    expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth)).toBe(true);
    await panel.screenshot({ path: testInfo.outputPath(`changes-${width}.png`) });
  }
  await click('Save selected as draft (1)');
  await operator.getByRole('button', { name: 'Publish snapshot' }).click();
  const { snapshots } = await history();
  expect(snapshots).toHaveLength(1);
  expect(snapshots[0].publishedAt).toBeNull();
  expect(snapshots[0].changes).toHaveLength(1);
  const draft = snapshots[0].changes[0].downloadUrl!;
  expect(await (await operator.request.get(draft)).body()).toEqual(edited);
  expect((await page.request.get(draft)).status()).toBe(403);
  await operator.getByRole('button', { name: 'Confirm publication' }).click();
  await expect(operator.getByText('Project snapshot published.')).toBeVisible();
  await expect(panel.getByRole('link', { name: 'Download original' })).not.toHaveAttribute('href', download!);
  expect(await (await operator.request.get(download!)).body()).toEqual(original);
  await click('Refresh changes');
  await expect(panel.getByRole('checkbox', { name: /added README/i })).toBeVisible();
  await expect(panel.getByRole('checkbox')).toHaveCount(1);
  await click('Disconnect and keep files');
  await click('Confirm disconnect');
  await expect(panel.getByRole('button', { name: 'Create workspace' })).toBeVisible();
  expect(await readFile(working)).toEqual(edited);
});

test('creates a multi-file workspace and resets the selection without deleting previous saves', async ({ operator }) => {
  const { fixture } = await syntheticStorage();
  await openProject(operator, 'Cable Guide');
  await operator.getByRole('tab', { name: 'Workspace' }).click();
  const panel = operator.getByRole('region', { name: 'Working folder' });
  const click = (name: string) => panel.getByRole('button', { name, exact: true }).click();
  await expect(panel.getByLabel('Files to copy')).toHaveValue('all');
  await click('Create workspace');
  await expect(panel.getByRole('listitem')).toHaveCount(3);
  const path = panel.getByLabel('working folder path', { exact: true });
  const previous = await path.inputValue();
  const oldFile = join(fixture, 'working', basename(previous), 'Desk Cable Guide.step');
  await writeFile(oldFile, 'unsaved CAD changes');
  await click('Reset workspace');
  await expect(panel.getByRole('alert')).toContainText('Unsaved changes');
  await click('Cancel');
  await expect(path).toHaveValue(previous);
  await click('Reset workspace');
  await panel.getByLabel('Files to copy').selectOption('studio');
  await click('Confirm reset');
  await expect(path).not.toHaveValue(previous);
  await expect(panel.getByRole('listitem')).toHaveCount(2);
  expect(await readFile(oldFile, 'utf8')).toBe('unsaved CAD changes');
  await click('Disconnect and keep files');
  await click('Confirm disconnect');
  await expect(panel.getByText('Workspace disconnected. Files and drafts were kept.')).toBeVisible();
});
