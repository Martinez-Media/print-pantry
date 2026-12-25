import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, realpath, rename, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, type Page } from '@playwright/test';
import type { CatalogPage, ImportIntakeResult, ImportRequest, RequesterWork } from '@print-pantry/contracts';
import { read, signIn, syntheticStorage, test } from './household';

test.setTimeout(90_000);

test('an operator reviews a link and files together, retries a lost upload and publishes only once', async ({ operator }) => {
  const unique = `caddy${randomUUID().replaceAll('-', '')}`;
  const url = `https://example.invalid/model/123-${unique}`;
  const file = { name: 'Caddy.stl', mimeType: 'application/octet-stream',
    buffer: Buffer.from(`solid ${unique}\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 7 0\nendloop\nendfacet\nendsolid ${unique}\n`) };
  const uploads: string[] = [];
  await operator.route('**/api/imports/*/files?*', async route => {
    uploads.push(new URL(route.request().url()).searchParams.get('uploadKey')!);
    if (uploads.length !== 1) return route.continue();
    const saved = await route.fetch();
    expect(saved.ok()).toBe(true);
    await route.abort('failed');
  });
  await operator.setViewportSize({ width: 360, height: 780 });
  const add = async () => {
    await operator.getByRole('link', { name: 'Add to library' }).click();
    await operator.getByLabel('Source URL').fill(url);
    await operator.getByLabel('Files or ZIP archives').setInputFiles(file);
    expect(await operator.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await operator.getByRole('button', { name: 'Review files', exact: true }).click();
  };
  const [created] = await Promise.all([operator.waitForResponse('**/api/imports', { timeout: 10_000 }), add()]);
  const { request } = await created.json() as { request: ImportRequest };
  expect(request.status).toBe('awaiting_files');
  await operator.getByRole('button', { name: 'Retry preparation' }).click({ timeout: 10_000 });
  const publish = operator.getByRole('button', { name: 'Publish to library' });
  await expect(publish).toBeEnabled();
  expect(uploads).toEqual([expect.any(String), uploads[0]]);
  const intake = () => read<ImportIntakeResult>(operator, `imports/${request.id}/intake`);
  const preview = await intake();
  expect(preview.intake.uploads).toHaveLength(1);
  expect(preview.intake.plan?.metadata.name).toBe(unique);
  expect(preview.projectId).toBeUndefined();
  await operator.getByText(/Review file layout/).click();
  await expect(operator.getByLabel('Proposed path for Caddy.stl')).toHaveValue('models/Caddy.stl');
  expect(await operator.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await publish.click();
  await operator.getByRole('link', { name: 'View library project' }).first().click();
  expect((await intake()).projectId).toBeTruthy();
  await operator.goto('/');
  await add();
  await expect(operator.getByText(/No files were uploaded/)).toBeVisible();
  expect(uploads).toHaveLength(2);
});

test('an operator adds local files without a source link', async ({ operator }) => {
  const name = `clamp${randomUUID().replaceAll('-', '')}`;
  await operator.getByRole('link', { name: 'Add to library' }).click();
  const add = operator.getByRole('region', { name: 'Add a model link or files' });
  await add.getByLabel('Files or ZIP archives').setInputFiles({
    name: `${name}.stl`, mimeType: 'application/octet-stream',
    buffer: Buffer.from(`solid ${name}\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 5 0\nendloop\nendfacet\nendsolid ${name}\n`),
  });
  await expect(add.getByText('Suggested from the filename')).toBeVisible();
  const created = operator.waitForResponse('**/api/imports/local');
  await add.getByRole('button', { name: 'Review files' }).click();
  const { request } = await (await created).json() as { request: ImportRequest };
  expect(request.source).toMatchObject({ provider: 'local', url: '', canonicalUrl: '' });
  await expect(operator.getByText(/1 included · 0 excluded/)).toBeVisible();
  await operator.getByRole('button', { name: 'Publish to library' }).click();
  await expect(operator.locator('.quick-review').getByRole('link', { name: 'View library project' })).toBeVisible();
  await operator.getByRole('button', { name: 'Back to links' }).click();
  const card = operator.getByRole('article', { name });
  await expect(card.getByText('Local files')).toBeVisible();
  await expect(card.getByRole('link', { name: /Open website/ })).toHaveCount(0);
});

async function submitLink(page: Page, title: string, url: string, intent: 'save' | 'print') {
  await page.getByRole('link', { name: 'Model links', exact: true }).click();
  await page.getByLabel('Source URL').fill(url);
  await page.getByLabel('Title (optional)').fill(title);
  if (intent === 'save') await page.getByLabel('Suggest a model only').check();
  else {
    await page.getByLabel('Quantity').fill('2');
    await page.getByLabel('Special request').check();
    await page.getByLabel('Describe your material or color').fill('Pearl white');
  }
  await page.getByRole('button', { name: 'Check source' }).click();
  const submitted = page.waitForResponse('**/api/imports');
  await page.getByRole('button', { name: intent === 'save' ? 'Suggest for the library' : 'Submit print request' }).click();
  const result = await submitted;
  expect(result.status()).toBe(201);
  const { request, submissionId }: { request: ImportRequest; submissionId: string } = await result.json();
  if (intent === 'print') {
    await expect(page.locator('.notice').getByRole('link', { name: 'Track your print' })).toHaveAttribute('href', `/requests#submission-${submissionId}`);
  }
  return request.id;
}

test('the 101st submission blocks cancellation and a late join invalidates the reviewed membership', async ({ page, operator }) => {
  await signIn(page, 'syntheticguest');
  const url = `https://example.invalid/assembly/${randomUUID()}`;
  const title = `Shared assembly ${randomUUID()}`;
  const id = await submitLink(page, title, url, 'save');
  const follow = async (notes: string) => {
    const response = await operator.request.post('/api/imports', { data: { url, notes, submissionKey: randomUUID() } });
    expect(response.status()).toBe(201);
    expect((await response.json()).request.id).toBe(id);
    await response.dispose();
  };
  // Bury the original requester beyond the operator's first page.
  for (let i = 0; i < 100; i++) await follow(`Operator note ${i}`);
  await operator.getByRole('link', { name: 'Model links', exact: true }).click();
  const card = operator.getByRole('article', { name: title });
  const cancel = card.getByRole('button', { name: 'Cancel import for everyone' });
  const confirm = card.getByRole('button', { name: 'Confirm cancel' });
  const more = card.getByRole('button', { name: 'Load more submissions' });
  await card.getByText('Decision note, decline or cancel').click();
  await expect(cancel).toBeDisabled();
  await expect(card.getByRole('button', { name: 'Decline import' })).toBeDisabled();
  await card.getByText('Household submissions and history').click();
  await expect(card.getByText('syntheticguest', { exact: true })).toHaveCount(0);
  await more.click();
  await card.getByLabel(/Decision note/).fill('Cannot make this assembly');
  await cancel.click();
  await expect(card.getByRole('group', { name: 'Confirm shared decision' })).toContainText('syntheticguest');
  await follow('Changed after review');
  const conflict = operator.waitForResponse(response => response.url().endsWith(`/api/imports/${id}`) && response.request().method() === 'PATCH');
  await confirm.click();
  expect((await conflict).status()).toBe(409);
  await expect(confirm).toHaveCount(0);
  await expect(card.getByText('Changed after review')).toBeVisible();
  await expect(operator.getByRole('button', { name: 'Refresh imports' })).toBeEnabled();
  await expect(cancel).toBeDisabled();
  const own = await read<{ request: ImportRequest }>(page, `imports/${id}`);
  expect(own.request.status).toBe('submitted');
  expect(own.request.submissions).toHaveLength(1);
  expect(own.request.membershipVersion).toBeUndefined();
  expect(own.request.nextSubmissions).toBeUndefined();
  await more.click();
  await cancel.click();
  await confirm.click();
  await expect(card.getByText('Canceled', { exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('article', { name: title }).getByText('Canceled', { exact: true })).toBeVisible();
});

test('a reviewed multi-file upload survives mount replacement and publishes the original bytes exactly once', async ({ page, operator }) => {
  await signIn(page, 'syntheticrequester');
  const unique = `spindle${randomUUID().replaceAll('-', '')}`;
  const title = `Fixture ${unique}`;
  const id = await submitLink(page, title, `https://example.invalid/spindle/${randomUUID()}`, 'print');
  await operator.getByRole('link', { name: 'Model links', exact: true }).click();
  const card = operator.getByRole('article', { name: title });
  const button = (name: string) => card.getByRole('button', { name, exact: true });
  await button('Accept and add files').click();
  const originalViewport = operator.viewportSize()!;
  await operator.setViewportSize({ width: 320, height: 740 });
  const picker = card.getByLabel('Files or ZIP archives');
  await expect(picker).toBeVisible();
  expect(await picker.evaluate(input => input.getBoundingClientRect().right <= innerWidth)).toBe(true);
  await operator.setViewportSize(originalViewport);
  const stl = Buffer.from(`solid ${unique}\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 3 0 0\nvertex 0 7 0\nendloop\nendfacet\nendsolid ${unique}\n`);
  const files = [
    { name: 'Spindle.stl', mimeType: 'application/octet-stream', buffer: stl },
    { name: 'README.md', mimeType: 'text/markdown', buffer: Buffer.from(`${title}: print flat, no supports.`) },
  ];
  await picker.setInputFiles(files);
  await button('Review files').click();
  await expect(card.getByText('Ready for review', { exact: true })).toBeVisible();
  await expect(card.getByText(/2 included · 0 excluded/)).toBeVisible();
  await expect(card.getByText('Original uploads (2)')).toBeVisible();
  const intake = () => read<ImportIntakeResult>(operator, `imports/${id}/intake`);
  const approved = await intake();
  expect(approved.intake.plan?.files.map(file => file.path).sort()).toEqual(['README.md', 'models/Spindle.stl']);
  const { fixture, managed } = await syntheticStorage();
  const original = join(fixture, `offline-${randomUUID()}`);
  const mount = join(fixture, 'intake');
  expect(await realpath(mount)).toBe(mount);
  expect((await lstat(join(mount, id))).isDirectory()).toBe(true);
  const projects = () => read<CatalogPage>(page, `catalog/projects?q=${unique}`);
  const before = await readdir(join(managed, 'projects'));
  const intakeHealth = async () => {
    const response = await operator.request.get('/api/storage-health');
    return (await response.json()).roots.intake;
  };
  let replacement = false;
  await rename(mount, original);
  try {
    // With a host browser and containerized API, directory cache invalidation
    // can lag the rename. Observe both transitions from the API's filesystem.
    await expect.poll(intakeHealth, { timeout: 15_000 }).toBe('unavailable');
    await mkdir(mount);
    replacement = true;
    await expect.poll(intakeHealth, { timeout: 15_000 }).toBe('ready');
    const refused = operator.waitForResponse(`**/api/imports/${id}/publish`);
    await button('Publish to library').click();
    expect((await refused).status()).toBe(409);
    await expect(card.getByText(/Restore the approved intake and managed mounts/).first()).toBeVisible();
    expect(await readdir(mount)).toEqual([]);
    expect((await readdir(join(managed, 'projects'))).sort()).toEqual(before.sort());
    expect((await projects()).total).toBe(0);
    expect(await intake()).toMatchObject({ revision: approved.revision, intake: { plan: approved.intake.plan } });
  } finally {
    // Never recursively remove anything on the replacement mount.
    if (replacement) await rmdir(mount);
    await rename(original, mount);
  }
  const originalFile = approved.intake.uploads.find(file => file.name === 'Spindle.stl')!;
  await expect.poll(async () => {
    const result = await operator.request.get(`/api/imports/${id}/files/${originalFile.id}/original`);
    return result.status();
  }, { timeout: 15_000 }).toBe(200);
  await operator.reload();
  await button('Open import workspace').click();
  await button('Publish to library').click();
  await expect(card.getByText('1 print request awaiting file selection')).toBeVisible();
  await expect(card.getByRole('link', { name: 'Choose print files' })).toHaveAttribute('href', `/queue#import-${id}`);
  const published = await intake();
  expect(published.projectId).toBeTruthy();
  const retry = await operator.request.post(`/api/imports/${id}/publish`, {
    data: { expectedRevision: approved.revision, confirmDuplicates: false },
  });
  expect(retry.status()).toBe(200);
  expect(await retry.json()).toMatchObject({ projectId: published.projectId, revision: published.revision });
  expect(await projects()).toMatchObject({ total: 1, items: [{ id: published.projectId }] });
  await page.reload();
  await page.getByRole('article', { name: title }).getByRole('link', { name: 'View library project' }).click();
  await page.getByText('Source files and downloads', { exact: true }).click();
  for (const file of files) {
    const link = page.locator('.request-file-option, .files-section li').filter({ hasText: file.name })
      .getByRole('link', { name: 'Download', exact: true });
    await expect(link).toHaveAttribute('href', /versionId=/);
    const response = await page.request.get((await link.getAttribute('href'))!);
    expect(response.status()).toBe(200);
    expect(await response.body()).toEqual(file.buffer);
  }
  const mine = () => read<RequesterWork>(page, 'requests/mine');
  const pending = (await mine()).pending.filter(item => item.importId === id);
  expect(pending).toMatchObject([{ projectId: published.projectId, print: { quantity: 2, preference: { description: 'Pearl white' } } }]);
  await card.getByRole('link', { name: 'Choose print files' }).click();
  const review = operator.locator(`#submission-${pending[0].id}`);
  await expect(review).toBeFocused();
  await review.getByText('Review files').click();
  await review.getByRole('checkbox', { name: /Spindle\.stl/ }).check();
  await review.getByRole('button', { name: 'Confirm files' }).click();
  await expect(review).toHaveCount(0);
  await page.getByRole('link', { name: 'Requests', exact: true }).click();
  const work = await mine();
  expect(work.pending.some(item => item.importId === id)).toBe(false);
  const prints = work.active.filter(item => item.submissionId === pending[0].id);
  expect(prints).toMatchObject([{ status: 'requested', quantity: 2, selected: [{ name: 'Spindle.stl' }] }]);
  const request = page.getByRole('article', { name: `${title} · Request ${prints[0].id.slice(0, 8)}` });
  await expect(request.getByText('Pearl white')).toBeVisible();
  await expect(request).toHaveAttribute('id', `request-${prints[0].id}`);
});
