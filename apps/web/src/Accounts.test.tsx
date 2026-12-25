import { StrictMode } from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { AccountDirectory } from '@print-pantry/contracts';
import { App } from './App.js';
import { LoginForm } from './AuthForms.js';

afterEach(() => {
  cleanup();
  window.history.replaceState({}, '', '/');
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const password = 'my pantry password';
const expiresAt = '2030-01-02T12:00:00Z';

function mockApi(...responses: Response[]) {
  const fetch = vi.fn(async (path: string, init: RequestInit) => {
    const response = responses.shift();
    if (!response) throw new Error(`Unexpected ${init.method ?? 'GET'} ${path}`);
    return response;
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

function operator(directory: AccountDirectory, ...responses: Response[]) {
  window.history.replaceState({}, '', '/settings/users');
  const fetch = mockApi(Response.json({ user: { id: 'u1', username: 'maker', role: 'operator' } }), Response.json(directory), ...responses);
  render(<App />);
  return fetch;
}

it('opts in to a remembered personal device only on the sign-in form', () => {
  const login = vi.fn().mockResolvedValue(undefined);
  render(<LoginForm onLogin={login} busy={false} error="" clearError={vi.fn()} />);
  fireEvent.change(screen.getByLabelText('Username'), { target: { value: 'maker' } });
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: password } });
  fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
  expect(login).toHaveBeenLastCalledWith('maker', password, false);
  fireEvent.click(screen.getByLabelText('Remember this personal device'));
  fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
  expect(login).toHaveBeenLastCalledWith('maker', password, true);
  fireEvent.click(screen.getByRole('button', { name: 'Request access' }));
  expect(screen.queryByRole('checkbox')).toBeNull();
});

it('requests access from sign-in without signing in or revealing the account status', async () => {
  const fetch = mockApi(Response.json({ error: 'Sign in required' }, { status: 401 }),
    Response.json({ code: '8f72eca1', message: 'Not for display' }, { status: 202 }));
  render(<App />);
  fireEvent.click(await screen.findByRole('button', { name: 'Request access' }));
  const username = screen.getByLabelText('Username');
  fireEvent.change(username, { target: { value: '1me' } });
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: password } });
  fireEvent.click(screen.getByRole('button', { name: 'Send request' }));
  expect(fetch).toHaveBeenCalledTimes(1);
  fireEvent.change(username, { target: { value: 'New-maker.1' } });
  fireEvent.click(screen.getByRole('button', { name: 'Send request' }));
  expect((await screen.findByRole('status')).textContent).toContain('operator approval');
  expect(screen.getByText('8f72eca1')).toBeTruthy();
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  fireEvent.click(screen.getByRole('button', { name: 'Copy code' }));
  await screen.findByText(/Request code copied/);
  expect(writeText).toHaveBeenCalledWith('8f72eca1');
  expect(screen.getByText(/Save the code before leaving/)).toBeTruthy();
  expect(screen.queryByText('Not for display')).toBeNull();
  expect(fetch).toHaveBeenLastCalledWith('/api/auth/signup', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ username: 'New-maker.1', password }),
  }));
  fireEvent.click(screen.getByRole('button', { name: 'Back to sign in' }));
  expect((screen.getByLabelText('Password') as HTMLInputElement).value).toBe('');
});

it('scrubs the setup fragment under Strict Mode and posts only on submit, without starting a session', async () => {
  window.history.replaceState({}, '', '/setup#token=token%2Bvalue');
  const fetch = mockApi(Response.json({ username: 'taylor' }, { status: 201 }));
  render(<StrictMode><App /></StrictMode>);
  expect(window.location.href).toBe(`${window.location.origin}/setup`);
  expect(window.history.state).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: password } });
  fireEvent.click(screen.getByRole('button', { name: 'Set password' }));
  expect(await screen.findByText('taylor')).toBeTruthy();
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenCalledWith('/api/auth/setup', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ token: 'token+value', password }),
  }));
  expect(screen.getByRole('link', { name: 'Sign in' }).getAttribute('href')).toBe('/sign-in');
  expect(screen.queryByLabelText('Password')).toBeNull();
});

it('rejects query-only setup links without submitting or checking a session', () => {
  window.history.replaceState({}, '', '/setup?token=wrong');
  const fetch = mockApi();
  render(<App />);
  expect(screen.getByRole('alert').textContent).toContain('full setup link');
  expect(window.location.search).toBe('');
  expect(screen.queryByLabelText('Password')).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
});

it('clears the previous password when another invitation opens in the same tab', async () => {
  window.history.replaceState({}, '', '/setup#token=first');
  const fetch = mockApi(Response.json({ username: 'joan' }, { status: 201 }));
  render(<App />);
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'first password' } });
  window.history.replaceState({}, '', '/setup#token=second');
  fireEvent(window, new HashChangeEvent('hashchange'));
  expect(window.location.hash).toBe('');
  expect((screen.getByLabelText('Password') as HTMLInputElement).value).toBe('');
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: password } });
  fireEvent.click(screen.getByRole('button', { name: 'Set password' }));
  await screen.findByText('joan');
  expect(fetch).toHaveBeenCalledWith('/api/auth/setup', expect.objectContaining({
    body: JSON.stringify({ token: 'second', password }),
  }));
});

it('shows a rejected setup link without signing in', async () => {
  window.history.replaceState({}, '', '/setup#token=used');
  const fetch = mockApi(Response.json({ error: 'This setup link is no longer valid.' }, { status: 410 }));
  render(<App />);
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: password } });
  fireEvent.click(screen.getByRole('button', { name: 'Set password' }));
  expect((await screen.findByRole('alert')).textContent).toContain('no longer valid');
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('keeps trusted requesters out of the user directory', async () => {
  window.history.replaceState({}, '', '/settings/users');
  const fetch = mockApi(Response.json({ user: { id: 'u1', username: 'morgan', role: 'requester', canAccessSourceFiles: true } }));
  render(<App />);
  expect((await screen.findByRole('alert')).textContent).toContain('requires operator access');
  expect(screen.queryByRole('link', { name: 'Settings' })).toBeNull();
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('approves with the selected privileges and refreshes after a conflicting decline', async () => {
  const directory: AccountDirectory = {
    users: [{ id: 'old', username: 'inactive', access: 'requester', disabled: true }],
    pending: [{ id: 'p1', username: 'sam', createdAt: expiresAt }, { id: 'p2', username: 'jay', createdAt: expiresAt }],
    invitations: [],
  };
  const approved: AccountDirectory = {
    ...directory, users: [...directory.users, { id: 'u2', username: 'sam', access: 'trusted', disabled: false }],
    pending: directory.pending.slice(1),
  };
  const fetch = operator(directory, new Response(null, { status: 204 }), Response.json(approved),
    Response.json({ error: 'Already decided.' }, { status: 409 }), Response.json({ ...approved, pending: [] }));
  const row = within(await screen.findByRole('form', { name: 'Request from sam' }));
  expect(screen.getByRole('link', { name: 'Users' }).getAttribute('aria-current')).toBe('page');
  await waitFor(() => expect(screen.getByRole('link', { name: 'Users' }).textContent).toContain('2'));
  expect(screen.getByText('Disabled')).toBeTruthy();
  const select = row.getByRole('combobox', { name: 'Access for sam' });
  expect((select as HTMLSelectElement).value).toBe('requester');
  fireEvent.change(select, { target: { value: 'trusted' } });
  fireEvent.change(screen.getByLabelText('Access for jay'), { target: { value: 'operator' } });
  expect(row.getByText(/download source files/)).toBeTruthy();
  fireEvent.click(row.getByRole('button', { name: 'Approve' }));
  await screen.findByText('Active');
  expect(screen.getByLabelText('Access for jay')).toHaveProperty('value', 'operator');
  expect(screen.getByRole('button', { name: 'Approve as operator' })).toBeTruthy();
  expect(fetch).toHaveBeenCalledWith('/api/accounts/p1/approve', expect.objectContaining({ method: 'POST', body: '{"access":"trusted"}' }));
  fireEvent.click(screen.getByRole('button', { name: 'Decline' }));
  expect(await screen.findByText('Already decided.')).toBeTruthy();
  expect(await screen.findByText('No requests waiting for approval.')).toBeTruthy();
  expect(fetch).toHaveBeenCalledWith('/api/accounts/p2/decline', expect.objectContaining({ method: 'POST', body: '{}' }));
  expect(screen.queryByRole('combobox')).toBeNull();
});

it('creates a private one-time link, provides manual copy and clears the link on revocation', async () => {
  const directory = { users: [], pending: [], invitations: [] };
  const invitation = { id: 'i1', username: 'taylor', access: 'operator', expiresAt };
  const fetch = operator(directory, Response.json({ token: 'token+value', expiresAt }, { status: 201 }),
    Response.json({ ...directory, invitations: [invitation] }), new Response(null, { status: 204 }), Response.json(directory));
  await screen.findByText('No unused setup links.');
  fireEvent.click(screen.getByRole('button', { name: 'Create account' }));
  fireEvent.change(screen.getByLabelText('Username'), { target: { value: invitation.username } });
  const select = screen.getByRole('combobox', { name: 'Access' });
  expect((select as HTMLSelectElement).value).toBe('requester');
  fireEvent.change(select, { target: { value: 'operator' } });
  expect(screen.getByText(/Full access to files, users/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Create operator setup link' }));
  const link = await screen.findByLabelText('Setup link') as HTMLInputElement;
  expect(link.value).toBe(`${location.origin}/setup#token=token%2Bvalue`);
  expect(fetch).toHaveBeenCalledWith('/api/accounts/invite', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ username: 'taylor', access: 'operator' }),
  }));
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  fireEvent.click(screen.getByRole('link', { name: 'Printers' }));
  fireEvent.click(screen.getByRole('button', { name: 'Done' }));
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(screen.getByLabelText('Setup link')).toBe(link);
  expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(false);
  const writeText = vi.fn().mockRejectedValueOnce(new Error('Blocked')).mockResolvedValueOnce(undefined);
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  fireEvent.click(screen.getByRole('button', { name: 'Copy link' }));
  await screen.findByText(/Copy the selected link manually/);
  expect(link.selectionEnd).toBe(link.value.length);
  fireEvent.click(screen.getByRole('button', { name: 'Copy link' }));
  await screen.findByText('Setup link copied.');
  expect(writeText).toHaveBeenCalledWith(link.value);
  expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(true);
  fireEvent.click(await screen.findByRole('button', { name: 'Revoke' }));
  await screen.findByText('No unused setup links.');
  expect(screen.queryByLabelText('Setup link')).toBeNull();
  expect(fetch).toHaveBeenCalledWith('/api/accounts/i1/revoke', expect.objectContaining({ method: 'POST', body: '{}' }));
});
