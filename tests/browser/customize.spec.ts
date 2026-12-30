import { expect } from '@playwright/test';
import { read, signIn, test } from './household';
import type { PrintRequestDetail } from '@print-pantry/contracts';

test('an operator exposes a preset and a requester queues only the last rendered shape', async ({ page, operator }, testInfo) => {
  test.setTimeout(120_000);
  await operator.getByRole('link', { name: 'Add to library' }).click();
  const add = operator.getByRole('region', { name: 'Add a model link or files' });
  await add.getByLabel('Files or ZIP archives').setInputFiles({
    name: 'Luggage Tag.scad', mimeType: 'application/octet-stream',
    buffer: Buffer.from(`/* [Dimensions] */
// Width in mm
width = 60; // [30:5:100]
// Depth
depth = 25; // [10:40]
// Include hole
hole = true;
private_value = 3;
difference() {
  cube([width, depth, private_value]);
  if (hole) translate([5, 12, -1]) cylinder(h=5,r=2,$fn=20);
}`),
  });
  await add.getByRole('button', { name: 'Review files' }).click();
  await operator.getByRole('button', { name: 'Publish to library' }).click();
  await operator.locator('.quick-review').getByRole('link', { name: 'View library project' }).click();
  await operator.getByRole('tab', { name: 'Manage' }).click();
  const project = new URL(operator.url()).pathname;
  await operator.locator('.scad-rule > summary').click();
  await operator.getByLabel('Allow customization').check();
  await operator.getByRole('checkbox', { name: /Width in mm/ }).check();
  await operator.getByRole('checkbox', { name: /Depth/ }).check();
  await operator.getByRole('checkbox', { name: /Include hole/ }).check();
  await operator.getByText('Units and help for requesters').click();
  await operator.getByLabel('Unit for Depth').fill('mm');
  await operator.getByLabel('Hint for Include hole').fill('Add a hole for a key ring.');
  await operator.getByText('Add a preset', { exact: true }).click();
  await operator.getByLabel('Preset name').fill('Wide');
  await operator.getByLabel('Recommend this preset').check();
  await operator.getByRole('spinbutton', { name: 'Width in mm' }).fill('85');
  await operator.getByRole('button', { name: 'Save customization' }).click();
  await expect(operator.getByText(/Customization saved/)).toBeVisible();
  await signIn(page, 'syntheticguest');
  await page.goto(project);
  await page.getByRole('button', { name: /Customize Luggage Tag/i }).click();
  const submit = page.getByRole('button', { name: 'Submit print request' });
  await expect(submit).toBeDisabled();
  await expect(page.getByText(/private.value/i)).toHaveCount(0);
  const preset = page.getByRole('button', { name: /Wide.*Recommended.*Width in mm: 85.*Depth: 25 mm/ });
  await expect(preset).toHaveAttribute('aria-pressed', 'true');
  const adjust = page.getByText('Adjust dimensions and options');
  await expect(page.getByRole('slider')).toHaveCount(0);
  await adjust.click();
  await expect(page.getByText('Add a hole for a key ring.')).toBeVisible();
  await expect(page.getByRole('spinbutton', { name: 'Width in mm' })).toHaveValue('85');
  await page.getByRole('button', { name: 'Restore defaults' }).click();
  await page.getByRole('slider', { name: 'Width in mm slider' }).press('ArrowRight');
  await expect(page.getByRole('spinbutton', { name: 'Width in mm' })).toHaveValue('65');
  const depth = page.getByRole('spinbutton', { name: 'Depth (mm)' });
  await page.getByRole('slider', { name: 'Depth slider' }).press('ArrowRight');
  await expect(depth).toHaveValue('25.1');
  await depth.fill('42');
  await expect(page.getByText('Enter a number from 10 to 40 mm.')).toBeVisible();
  await adjust.click();
  const renders: string[] = [];
  page.on('request', req => {
    if (req.url().endsWith('/customizers/preview')) renders.push(req.url());
  });
  await page.getByRole('button', { name: 'Generate preview' }).click();
  await expect(depth).toBeFocused();
  expect(renders).toHaveLength(0);
  await preset.click();
  await adjust.click();
  await page.getByRole('button', { name: 'Generate preview' }).click();
  await expect(page.getByText('≈ 85 × 25 × 3 mm')).toBeVisible({ timeout: 35_000 });
  await expect(page.getByRole('link', { name: 'Download STL' })).toHaveCount(0);
  await expect(submit).toBeEnabled();
  await adjust.click();
  await page.getByRole('spinbutton', { name: 'Width in mm' }).fill('74');
  await expect(page.getByText('Use increments of 5 starting at 30.')).toBeVisible();
  await expect(page.getByText(/Previous preview/)).toBeVisible();
  await expect(page.getByText('≈ 85 × 25 × 3 mm')).toHaveCount(0);
  await page.getByRole('spinbutton', { name: 'Width in mm' }).fill('75');
  await depth.clear();
  await depth.pressSequentially('25.053');
  await expect(depth).toHaveValue('25.053');
  await expect(submit).toBeDisabled();
  await page.getByRole('tab', { name: 'Overview' }).click();
  await page.getByRole('tab', { name: 'Request' }).click();
  await expect(page.getByRole('spinbutton', { name: 'Width in mm' })).toHaveValue('75');
  await page.setViewportSize({ width: 390, height: 850 });
  await page.getByRole('button', { name: 'Update preview' }).click();
  await expect(page.getByText('≈ 75 × 25.05 × 3 mm')).toBeInViewport({ timeout: 35_000 });
  await page.getByRole('button', { name: 'View updated preview' }).click();
  await expect(page.getByRole('group', { name: /Luggage Tag preview/i })).toBeFocused();
  await expect(page.getByText(/Previous preview/)).toHaveCount(0);
  expect(renders).toHaveLength(2);
  await expect(depth).toHaveValue('25.053');
  await expect(submit).toBeEnabled();
  for (const width of [1365, 390]) {
    await page.setViewportSize({ width, height: 850 });
    await expect(page.getByRole('img', { name: /in your chosen colors/ })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`custom-${width}.png`), fullPage: true });
  }
  const sent = page.waitForResponse('**/api/requests');
  await submit.click();
  const { request } = await (await sent).json();
  expect(request.selected).toEqual([]);
  const saved = await read<{ request: PrintRequestDetail }>(operator, `requests/${request.id}`);
  expect(saved.request.customization?.values).toEqual({ width: 75, depth: 25.053, hole: true });
  const url = saved.request.selected[0].downloadUrl!;
  expect((await page.request.get(url)).status()).toBe(403);
  const stl = await operator.request.get(url);
  expect(stl.ok()).toBe(true);
  expect((await stl.body()).readUInt32LE(80)).toBeGreaterThan(12);
});
