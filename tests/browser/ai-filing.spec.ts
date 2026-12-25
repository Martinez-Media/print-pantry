import { expect } from '@playwright/test';
import type { LibraryReview, ReviewFinding } from '@print-pantry/contracts';
import { openProject, signIn, test } from './household';

test('a saved review explains spacing changes and keeps technical comparisons available', async ({ operator }) => {
  const title: ReviewFinding = { id: 'title', projectId: '1', fileId: null, source: 'local', kind: 'title',
    before: 'Desk+Cable+Guide', after: 'Desk Cable Guide', state: 'applied',
    reason: 'Normalize encoded separators or extra spaces.', evidence: ['Desk+Cable+Guide'] };
  const review: LibraryReview = {
    id: 'saved', revision: 2, createdAt: new Date().toISOString(), projects: [{ id: '1', name: 'Desk Cable Guide', files: 2 }],
    compared: 2, skipped: 0, ai: null, findings: [title,
      { ...title, id: 'file', fileId: '2', kind: 'file', state: 'dismissed', before: 'Guide .stl', after: 'Guide.stl' },
      { ...title, id: 'check', kind: 'inspect', state: 'open', after: null, evidence: ['Guide .stl', 'Clip.stl'],
        reason: 'Same STL bounding-box spans, different triangle records. Check the intended scale and variant; STL has no units.' }],
  };
  await operator.route('**/api/library/reviews/saved', route => route.fulfill({ json: review }));
  await operator.setViewportSize({ width: 375, height: 812 });
  await operator.goto('/library-review?review=saved');
  await expect(operator.getByRole('region', { name: 'Review summary' })).toContainText('You cleaned up the spacing in 1 name.');
  const check = operator.getByRole('article').first();
  await expect(check).toContainText('Check the size and version in your slicer');
  await expect(check.getByText(/triangle records/)).toBeHidden();
  await check.getByText('What to compare').click();
  await expect(check.getByText(/triangle records/)).toBeVisible();
  await expect(operator.getByText(/Spaces make the words easier/)).toBeVisible();
});

test('reviewed AI filing survives reload, publication, search and download without applying unselected changes', async ({ operator, page }) => {
  test.setTimeout(90_000);
  const button = (name: string) => operator.getByRole('button', { name, exact: true });
  await operator.goto('/settings/ai');
  await operator.getByLabel('Name', { exact: true }).fill('Fixture');
  await operator.getByLabel('OpenAI API key').fill('synthetic-only');
  await button('Connect and load models').click();
  await operator.getByRole('combobox', { name: 'Model', exact: true }).selectOption('fixture-model');
  await button('Save as default').click();
  const provider = operator.getByRole('combobox', { name: 'Default provider' });
  await expect(provider.locator('option:checked')).toHaveText('Fixture / fixture-model');
  await expect(provider).not.toHaveValue('');

  await operator.goto('/import-library');
  await operator.getByLabel('Start in a folder').fill('Filing');
  await button('Browse folders').click();
  const folder = operator.getByLabel('Import Filing/Kabelhalter M3 (+Video)', { exact: true });
  await folder.click();
  await expect(folder).toBeChecked();
  await button('Review organization').click();
  const destination = (name: string) => operator.getByLabel(`Destination for ${name} in Filing/Kabelhalter M3 (+Video)`, { exact: true });
  await expect(destination('Desk+Cable+Clip.stl')).toHaveValue('models/Desk Cable Clip.stl');
  const generate = button('Generate proposal');
  operator.once('dialog', dialog => dialog.dismiss());
  await generate.click();
  await expect(button('Apply selected changes')).toBeDisabled();
  operator.once('dialog', dialog => dialog.accept());
  await generate.click();
  const metadata = operator.getByLabel('Use AI project details for Filing/Kabelhalter M3 (+Video)');
  await expect(metadata).toBeVisible({ timeout: 15_000 });
  await operator.reload();
  await expect(metadata).not.toBeChecked();
  await metadata.check();
  await operator.getByLabel(/Use AI destination for Bracket final-FINAL/).check();
  await expect(button('Prepare files')).toBeDisabled();
  await button('Apply selected changes').click();
  await expect(operator.getByLabel('Project name for Filing/Kabelhalter M3 (+Video)')).toHaveValue('Kabelhalter M3 (+ Video)');
  await expect(operator.getByLabel('English display title')).toHaveValue('Cable Holder M3 (+ Video)');
  await expect(destination('Bracket final-FINAL.step')).toHaveValue('models/Bracket.step');
  await expect(destination('Cover final-FINAL.stl')).toHaveValue('models/Cover final-FINAL.stl');
  await expect(destination('Old+Cable+Clip_backup.zip')).toHaveValue('zip/backup/Old+Cable+Clip backup.zip');
  await button('Prepare files').click();
  await button('Publish to managed library').click({ timeout: 15_000 });
  await expect(operator.getByText('Published to the managed library')).toBeVisible({ timeout: 15_000 });
  await button('Verify managed copies').click();
  await expect(operator.getByText('1 of 1 verified')).toBeVisible();

  await signIn(page, 'syntheticrequester');
  await openProject(page, 'Cable Holder M3 (+ Video)');
  await page.getByText('Source files and downloads', { exact: true }).click();
  const link = page.locator('.request-file-option, .files-section li').filter({ hasText: 'Bracket.step' }).getByRole('link', { name: 'Download', exact: true });
  await expect(link).toHaveAttribute('href', /versionId=/);
  const download = await page.request.get((await link.getAttribute('href'))!);
  expect(download.status()).toBe(200);
  expect(await download.text()).toBe('synthetic bracket');

  await operator.getByRole('link', { name: 'Settings', exact: true }).click();
  await operator.getByRole('navigation', { name: 'Settings sections' }).getByRole('link', { name: 'Library' }).click();
  await operator.getByRole('link', { name: 'Review names' }).click();
  await operator.getByLabel('Find projects to review').fill('Cable Guide');
  await button('Search').click();
  await expect(operator).toHaveURL(/\/library-review\?q=Cable\+Guide/);
  await operator.getByRole('checkbox', { name: /Cable Guide/ }).check();
  await button('Compare locally').click();
  const review = operator.getByRole('heading', { name: '1 project · 3 files' });
  await expect(review).toBeVisible();
  const summary = operator.getByRole('region', { name: 'Review summary' });
  await expect(summary).toContainText('1 item needs a closer look');
  const check = operator.getByRole('article', { name: /Take a closer look/ });
  await expect(check).toContainText('These files match exactly');
  await check.getByText('What to compare').click();
  await expect(check.getByText(/Identical file hashes/)).toBeVisible();
  await check.getByRole('button', { name: 'Mark reviewed' }).click();
  await expect(summary).not.toContainText('needs a closer look');
  const suggestions = button('Get AI suggestions');
  operator.once('dialog', d => d.dismiss());
  await suggestions.click();
  await expect(suggestions).toBeEnabled();
  operator.once('dialog', d => d.accept());
  await suggestions.click();
  await expect(operator.getByText('Desk Cable Guide', { exact: true })).toBeVisible();
  const saved = operator.url();
  await operator.reload();
  const file = operator.getByRole('article', { name: /File name/ });
  const title = operator.getByRole('article', { name: /Project title/ });
  await expect(summary).toContainText('Suggested changes: make 1 project title more specific and fix the spelling in 1 file name.');
  await file.getByRole('button', { name: 'Use this name' }).click();
  await expect(file.getByText('Applied', { exact: true })).toBeVisible();
  await expect(summary).toContainText('You fixed the spelling in 1 file name.');
  await expect(summary).toContainText('Suggested changes: make 1 project title more specific.');
  await title.getByRole('button', { name: 'Use this name' }).click();
  await expect(title.getByText('Applied', { exact: true })).toBeVisible();
  await openProject(page, 'Desk Cable Guide');
  await page.getByText('Source files and downloads', { exact: true }).click();
  const corrected = page.locator('.request-file-option').filter({ hasText: 'Cable Giude.stl' });
  await expect(corrected).toContainText('Cable Guide.stl');
  await expect(corrected).toContainText('Cable Giude.stl');
  const original = await page.request.get((await corrected.getByRole('link', { name: 'Download' }).getAttribute('href'))!);
  expect(original.status()).toBe(200);
  expect(original.headers()['content-disposition']).toContain('Cable Giude.stl');
  await page.goto(saved);
  await expect(page.getByRole('alert')).toContainText('operator access');
  await operator.reload();
  await expect(summary).toContainText('You made 1 project title more specific and fixed the spelling in 1 file name.');
  await expect(title.getByText('Applied in this review')).toBeVisible();
  await title.getByRole('button', { name: 'Undo' }).click();
  await expect(title.getByText('Undone')).toBeVisible();
  await file.getByRole('button', { name: 'Undo' }).click();
  await expect(file.getByText('Undone')).toBeVisible();
  await expect(summary).toContainText('No names changed in this review.');
  await expect(summary).not.toContainText('fixed the spelling');
  await openProject(page, 'Cable Guide');
  await page.getByText('Source files and downloads', { exact: true }).click();
  await expect(page.locator('.request-file-option').filter({ hasText: 'Cable Giude.stl' })).not.toContainText('Cable Guide.stl');
});
