import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import type { AiProviderProfile, LegacyImportSession, SiteAiSettings } from '@print-pantry/contracts';
import { AiSettings } from './AiSettings.js';
import { AiOrganization } from './AiOrganization.js';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });
const profile: AiProviderProfile = { id: 'provider', kind: 'openai', name: 'Household', model: null, hasCredential: true,
  models: [{ id: 'account-model', name: 'Account model', vision: null }], modelsUpdatedAt: null, allowImages: false, supportsImages: false, maxInputChars: 40000, maxOutputTokens: 8000 };
const settings: SiteAiSettings = { revision: 2, encryptedStorageReady: true, providers: [profile], defaultProviderId: null };
const session: LegacyImportSession = { id: 'import-id', revision: 3, state: 'planned', createdAt: '', updatedAt: '',
  tree: { path: '', name: '', kind: 'directory', fileCount: 0, modelCount: 0, sizeBytes: 0, suggested: false, evidence: [], children: [] },
  selectedRoots: [], layout: 'standardize', projects: [], issues: [], lastError: null };

it('connects, loads models and saves an explicit default using each new revision', async () => {
  const calls = vi.fn().mockResolvedValueOnce({ ...settings, providers: [], revision: 0 })
    .mockResolvedValueOnce({ ...settings, providers: [{ ...profile, models: [] }], revision: 1 })
    .mockResolvedValueOnce(settings)
    .mockResolvedValueOnce({ ...settings, providers: [{ ...profile, model: 'account-model' }], revision: 3 })
    .mockResolvedValueOnce({ ...settings, providers: [{ ...profile, model: 'account-model' }], revision: 4, defaultProviderId: profile.id });
  render(<MemoryRouter><AiSettings request={calls} /></MemoryRouter>);
  fireEvent.change(await screen.findByLabelText('OpenAI API key'), { target: { value: 'test-only' } });
  expect(screen.getByText('Advanced limits').closest('details')?.open).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: 'Connect and load models' }));
  await screen.findByRole('option', { name: 'Account model' });
  expect(calls.mock.calls[2][0]).toBe(`${calls.mock.calls[1][0]}/models`);
  expect(JSON.parse(calls.mock.calls[2][1].body)).toEqual({ expectedRevision: 1 });
  expect(screen.getByLabelText('OpenAI API key')).toHaveProperty('value', '');
  fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'account-model' } });
  expect(screen.getByLabelText('Allow optional render sharing')).toHaveProperty('checked', false);
  fireEvent.click(screen.getByRole('button', { name: 'Save as default' }));
  await screen.findByText('Default provider and model saved.');
  expect(JSON.parse(calls.mock.calls[3][1].body)).toMatchObject({ expectedRevision: 2, model: 'account-model', allowImages: false });
  expect(calls.mock.calls[4][0]).toBe('/api/admin/ai/default');
  expect(JSON.parse(calls.mock.calls[4][1].body)).toEqual({ expectedRevision: 3, providerId: profile.id });
});

it('does not start model discovery after leaving a pending provider save', async () => {
  let finish!: (result: SiteAiSettings) => void;
  const save = new Promise<SiteAiSettings>(resolve => { finish = resolve; });
  const calls = vi.fn().mockResolvedValueOnce({ ...settings, providers: [] }).mockReturnValueOnce(save);
  const view = render(<MemoryRouter><AiSettings request={calls} /></MemoryRouter>);
  fireEvent.change(await screen.findByLabelText('OpenAI API key'), { target: { value: 'test-only' } });
  fireEvent.click(screen.getByRole('button', { name: 'Connect and load models' }));
  expect(calls).toHaveBeenCalledTimes(2);
  view.unmount();
  finish(settings);
  await save;
  expect(calls.mock.calls[1][1].signal.aborted).toBe(true);
  expect(calls).toHaveBeenCalledTimes(2);
});

it('recovers from failed model discovery without asking for the saved credential again', async () => {
  const calls = vi.fn().mockResolvedValueOnce({ ...settings, providers: [] })
    .mockResolvedValueOnce({ ...settings, providers: [{ ...profile, models: [] }], revision: 3 })
    .mockRejectedValueOnce(new Error('Connection failed')).mockResolvedValueOnce({ ...settings, revision: 4 });
  render(<MemoryRouter><AiSettings request={calls} /></MemoryRouter>);
  fireEvent.change(await screen.findByLabelText('OpenAI API key'), { target: { value: 'test-only' } });
  fireEvent.click(screen.getByRole('button', { name: 'Connect and load models' }));
  expect((await screen.findByRole('alert')).textContent).toContain('Credential saved');
  fireEvent.click(screen.getByRole('button', { name: 'Refresh account models' }));
  await screen.findByRole('option', { name: 'Account model' });
  expect(JSON.parse(calls.mock.calls[3][1].body)).toEqual({ expectedRevision: 3 });
});
it('saves only editable provider fields, never retrieves or resends the saved credential', async () => {
  const calls = vi.fn(async (_path: string, init?: RequestInit) => init?.method ? { ...settings, revision: 3 } : settings);
  async function request<Result>(path: string, init?: RequestInit) { return await calls(path, init) as Result; }
  render(<MemoryRouter><AiSettings request={request} /></MemoryRouter>);
  fireEvent.change(await screen.findByLabelText('Model'), { target: { value: 'account-model' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save provider' }));
  await waitFor(() => expect(calls).toHaveBeenCalledTimes(2));
  const body = JSON.parse(String(calls.mock.calls[1][1]?.body));
  expect(body.model).toBe('account-model');
  expect(body.credential).toBeUndefined();
  expect(body.hasCredential).toBeUndefined();
  expect(body.models).toBeUndefined();
  expect(body.allowImages).toBe(false);
});

it('does not save credentials when encrypted storage is unavailable', async () => {
  async function request<Result>() { return { ...settings, providers: [], encryptedStorageReady: false } as Result; }
  render(<MemoryRouter><AiSettings request={request} /></MemoryRouter>);
  expect(await screen.findByRole('alert')).toBeTruthy();
  expect((screen.getByRole('button', { name: 'Add provider' }) as HTMLButtonElement).disabled).toBe(true);
});

function Location() { const location = useLocation(); return <p>{location.pathname}{location.search}</p>; }
it('redirects an unconfigured import to settings while preserving the return session', async () => {
  async function request<Result>() { return settings as Result; }
  render(<MemoryRouter><Routes><Route path="/" element={<AiOrganization session={session} request={request} disabled={false} onSession={() => undefined} />} /><Route path="/settings/ai" element={<Location />} /></Routes></MemoryRouter>);
  fireEvent.click(await screen.findByRole('link', { name: 'Configure AI' }));
  expect(await screen.findByText('/settings/ai?returnTo=%2Fimport-library%3Fsession%3Dimport-id')).toBeTruthy();
});

it('requires popup confirmation of sharing and possible charges before generating', async () => {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  const calls = vi.fn(async (path: string, init?: RequestInit) => !init?.method && path === '/api/admin/ai' ? { ...settings, defaultProviderId: profile.id, providers: [{ ...profile, model: 'account-model' }] } : session);
  async function request<Result>(path: string, init?: RequestInit) { return await calls(path, init) as Result; }
  render(<MemoryRouter><AiOrganization session={session} request={request} disabled={false} onSession={() => undefined} /></MemoryRouter>);
  const generate = await screen.findByRole('button', { name: 'Generate proposal' });
  await waitFor(() => expect((generate as HTMLButtonElement).disabled).toBe(false));
  expect(screen.queryByRole('checkbox')).toBeNull();
  fireEvent.click(generate);
  expect(confirm).toHaveBeenCalledWith(expect.stringContaining('Usage charges may occur.'));
  expect(calls).toHaveBeenCalledTimes(1);
  confirm.mockReturnValue(true);
  fireEvent.click(generate);
  await waitFor(() => expect(calls).toHaveBeenCalledTimes(2));
  expect(JSON.parse(String(calls.mock.calls[1][1]?.body)).images).toEqual([]);
  expect(JSON.parse(String(calls.mock.calls[1][1]?.body)).providerId).toBe(profile.id);
});

it.each([
  { ...settings, defaultProviderId: profile.id },
  { ...settings, defaultProviderId: profile.id, providers: [{ ...profile, model: 'account-model', hasCredential: false }] },
  { ...settings, defaultProviderId: profile.id, providers: [] },
  { ...settings, defaultProviderId: profile.id, encryptedStorageReady: false, providers: [{ ...profile, model: 'account-model' }] },
])('offers configuration instead of generation for an unusable default: %j', async (unconfigured) => {
  async function request<Result>() { return unconfigured as Result; }
  render(<MemoryRouter><AiOrganization session={session} request={request} disabled={false} onSession={() => undefined} /></MemoryRouter>);
  expect(await screen.findByRole('link', { name: 'Configure AI' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Generate proposal' })).toBeNull();
});

it('allows retrying a settings lookup without generating a proposal', async () => {
  const calls = vi.fn().mockRejectedValueOnce(new Error('Settings temporarily unavailable')).mockResolvedValue({ ...settings, defaultProviderId: profile.id, providers: [{ ...profile, model: 'account-model' }] });
  async function request<Result>(path: string, init?: RequestInit) { return await calls(path, init) as Result; }
  render(<MemoryRouter><AiOrganization session={session} request={request} disabled={false} onSession={() => undefined} /></MemoryRouter>);
  expect((await screen.findByRole('alert')).textContent).toContain('Settings temporarily unavailable');
  fireEvent.click(screen.getByRole('button', { name: 'Retry AI setup' }));
  await waitFor(() => expect((screen.getByRole('button', { name: 'Generate proposal' }) as HTMLButtonElement).disabled).toBe(false));
  expect(calls).toHaveBeenCalledTimes(2);
  expect(calls.mock.calls.every(([path, init]) => path === '/api/admin/ai' && !init?.method)).toBe(true);
});

it('uses the site default without displaying model or provider information', async () => {
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  const alternate = { ...profile, id: 'alternate', kind: 'copilot' as const, name: 'GitHub', model: 'copilot-model' };
  const calls = vi.fn(async (path: string, init?: RequestInit) => !init?.method && path === '/api/admin/ai' ? {
    ...settings, defaultProviderId: profile.id, providers: [{ ...profile, model: 'account-model' }, alternate],
  } : session);
  async function request<Result>(path: string, init?: RequestInit) { return await calls(path, init) as Result; }
  render(<MemoryRouter><AiOrganization session={session} request={request} disabled={false} onSession={() => undefined} /></MemoryRouter>);
  await waitFor(() => expect((screen.getByRole('button', { name: 'Generate proposal' }) as HTMLButtonElement).disabled).toBe(false));
  expect(screen.queryByRole('combobox', { name: 'Proposal provider' })).toBeNull();
  expect(screen.queryByText('account-model')).toBeNull();
  expect(screen.queryByText('Household')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Generate proposal' }));
  await waitFor(() => expect(calls).toHaveBeenCalledTimes(2));
  expect(JSON.parse(String(calls.mock.calls[1][1]?.body)).providerId).toBe(profile.id);
  expect(calls.mock.calls[1][0]).toBe('/api/library/imports/import-id/ai');
});

it('does not display saved provider/model details or trigger inference on load', async () => {
  const proposed: LegacyImportSession = { ...session, aiProposal: { requestId: 'request', provider: 'Household', model: 'account-model',
    createdAt: '', imageCount: 0, error: null, status: 'ready', projects: [{ key: 'project', name: 'Holder', category: 'Tools', paths: [{ id: 'file', path: 'models/Small/part.stl' }] }] } };
  const calls = vi.fn(async (_path: string, init?: RequestInit) => { expect(init?.method).toBeUndefined(); return settings; });
  async function request<Result>(path: string, init?: RequestInit) { return await calls(path, init) as Result; }
  const onSession = vi.fn();
  render(<MemoryRouter><AiOrganization session={proposed} request={request} disabled={false} onSession={onSession} /></MemoryRouter>);
  expect(await screen.findByRole('link', { name: 'Configure AI' })).toBeTruthy();
  expect(screen.queryByText('account-model')).toBeNull();
  expect(screen.queryByRole('heading', { name: 'AI proposal' })).toBeNull();
  expect(screen.queryByRole('list', { name: 'Proposed folder tree' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Accept proposal' })).toBeNull();
  expect(calls).toHaveBeenCalledTimes(1);
  expect(onSession).not.toHaveBeenCalled();
});