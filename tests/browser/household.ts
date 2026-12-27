import { realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname } from 'node:path';
import { expect, test as base, type Page } from '@playwright/test';

export const baseURL = process.env.PANTRY_E2E_BASE_URL;
const password = process.env.PANTRY_E2E_PASSWORD;
const libraryRoot = process.env.PANTRY_E2E_SYNTHETIC_LIBRARY_ROOT;
if (!baseURL || !password || !libraryRoot || process.env.PANTRY_E2E_SYNTHETIC !== '1' ||
  new URL(baseURL).hostname !== '127.0.0.1') {
  throw new Error('Browser tests require a localhost synthetic app, generated library and test-only accounts');
}

export const test = base.extend<{ operator: Page }>({
  baseURL,
  browserName: 'chromium',
  launchOptions: { executablePath: process.env.PANTRY_E2E_BROWSER_PATH },
  operator: async ({ browser }, use) => {
    const context = await browser.newContext({ baseURL });
    try {
      const page = await context.newPage();
      await signIn(page, 'syntheticoperator');
      await use(page);
    } finally { await context.close(); }
  },
});

export async function syntheticStorage() {
  const managed = await realpath(libraryRoot!);
  const fixture = dirname(managed);
  if (basename(managed) !== 'managed' || !basename(fixture).startsWith('print-pantry-e2e-') ||
      dirname(fixture) !== await realpath(tmpdir())) {
    throw new Error('Refusing to modify storage outside a dedicated synthetic fixture directory');
  }
  return { fixture, managed };
}

export async function signIn(page: Page, username: 'syntheticrequester' | 'syntheticoperator' | 'syntheticguest') {
  await page.goto('/');
  await login(page, username);
}

export async function login(page: Page, username: string) {
  await page.getByLabel('Username').fill(username);
  await page.getByLabel('Password').fill(password!);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'Browse projects' })).toBeVisible();
}

export async function read<T>(page: Page, path: string): Promise<T> {
  const response = await page.request.get(`/api/${path}`);
  expect(response.status(), path).toBe(200);
  return response.json();
}

export async function openProject(page: Page, name = 'Desk Tray') {
  await page.getByRole('link', { name: 'Library', exact: true }).click();
  await page.getByRole('textbox', { name: 'Search projects' }).fill(name);
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  await page.getByRole('link', { name: `Open ${name} · Available`, exact: true }).click();
  await expect(page.getByRole('tab', { name: 'Overview', selected: true })).toBeVisible();
}

export async function chooseFiles(page: Page) {
  await openProject(page);
  await page.getByRole('tab', { name: 'Request' }).click();
  await pickPrintOption(page, 'Choose exact files');
}

export async function pickPrintOption(page: Page, name: string) {
  const form = page.getByRole('region', { name: 'Request this print' });
  await form.getByRole('button', { name: /^(Model |Choose a model )/ }).click();
  await form.getByRole('button', { name, exact: true }).click();
}
