import { randomUUID } from 'node:crypto';
import { expect, type Page } from '@playwright/test';
import { read, test } from './household';
import type { SessionUser } from '@print-pantry/contracts';

const username = () => `member-${randomUUID().slice(0, 18)}`;

async function signIn(page: Page, name: string, password: string) {
  await page.getByLabel('Username').fill(name);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Browse projects' })).toBeVisible();
  return (await read<{ user: SessionUser }>(page, 'auth/me')).user;
}

test('a sign-up cannot sign in until an operator approves it and starts without file access', async ({ page, operator }) => {
  const name = username();
  const password = randomUUID();
  await page.setViewportSize({ width: 360, height: 780 });
  await page.goto('/');
  await page.getByRole('button', { name: 'Request access' }).click();
  await page.getByLabel('Username').fill(name);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Send request' }).click();
  await expect(page.getByRole('heading', { name: 'Request received' })).toBeVisible();
  expect((await page.request.post('/api/auth/login', { data: { username: name, password } })).status()).toBe(401);
  await operator.reload();
  await expect(operator.getByRole('link', { name: 'Settings', exact: true })).toHaveAccessibleDescription(/pending access/);
  await operator.getByRole('link', { name: 'Settings', exact: true }).click();
  await operator.getByRole('link', { name: 'Users', exact: true }).click();
  const pending = operator.getByRole('form', { name: `Request from ${name}` });
  await expect(pending).toContainText(`Code: ${await page.getByRole('status').locator('strong').innerText()}`);
  await expect(pending.getByRole('combobox')).toHaveValue('requester');
  for (const width of [1280, 360]) {
    await operator.setViewportSize({ width, height: 800 });
    expect(await pending.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth)).toBe(true);
  }
  await pending.getByRole('button', { name: 'Approve' }).click();
  await expect(operator.getByText(`Approved ${name}.`)).toBeVisible();
  await expect(operator.getByRole('link', { name: 'Settings', exact: true })).not.toHaveAccessibleDescription(/pending access/);
  await page.getByRole('button', { name: 'Back to sign in' }).click();
  expect(await signIn(page, name, password)).toMatchObject({ username: name, role: 'requester', canAccessSourceFiles: false });
  await page.goto('/settings/users');
  await expect(page.getByRole('alert')).toContainText('operator access');
  expect((await page.request.get('/api/accounts')).status()).toBe(403);
});

test('a trusted account uses its private setup link once, then signs in normally', async ({ page, operator }) => {
  const name = username();
  const password = randomUUID();
  await operator.goto('/settings/users');
  await operator.getByRole('button', { name: 'Create account' }).click();
  await operator.getByLabel('Username').fill(name);
  await operator.getByRole('combobox', { name: 'Access', exact: true }).selectOption('trusted');
  await operator.getByRole('button', { name: 'Create setup link' }).click();
  const link = await operator.getByLabel('Setup link', { exact: true }).inputValue();
  expect(new URL(link).origin).toBe(new URL(operator.url()).origin);
  expect(new URL(link).search).toBe('');
  await operator.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await operator.getByRole('button', { name: 'Copy link' }).click();
  await expect(operator.getByText('Setup link copied.')).toBeVisible();
  await operator.getByRole('button', { name: 'Done' }).click();
  await expect(operator.getByRole('group', { name: `Invitation for ${name}` })).toBeVisible();
  await page.goto(link);
  await expect(page).toHaveURL(/\/setup$/);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Set password' }).click();
  await expect(page.getByRole('status')).toContainText(name);
  expect((await page.request.get('/api/auth/me')).status()).toBe(401);
  await page.getByRole('link', { name: 'Sign in' }).click();
  expect(await signIn(page, name, password)).toMatchObject({ username: name, role: 'requester', canAccessSourceFiles: true });
  await page.goto(link);
  await page.getByLabel('Password', { exact: true }).fill(randomUUID());
  await page.getByRole('button', { name: 'Set password' }).click();
  await expect(page.getByRole('alert')).toBeVisible();
  await page.goto('/sign-in');
  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();
});
