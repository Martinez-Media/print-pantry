import { useEffect, useId, useRef, useState } from 'react';
import type { AccountAccess, AccountDirectory } from '@print-pantry/contracts';
import { ApiError, apiRequest, errorMessage, useResource } from './api.js';
import { NewUsername } from './AuthForms.js';

const accessLevels = {
  requester: { name: 'Requester', detail: 'Can browse projects and request prints.' },
  trusted: { name: 'Trusted file access', detail: 'Can also download source files and see local file paths.' },
  operator: { name: 'Operator', detail: 'Full access to files, users, settings, the library and print queue. Operators can grant this same access to others.' },
} satisfies Record<AccountAccess, { name: string; detail: string }>;

type SetupLink = { username: string; url: string; expiresAt: string; access: AccountAccess };

function LocalTime({ date }: { date: string }) {
  return <time dateTime={date}>{new Date(date).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}</time>;
}

function AccessSelect({ username, disabled, selected, onSelect }: {
  username?: string; disabled: boolean; selected?: AccountAccess; onSelect: (access: AccountAccess) => void;
}) {
  const access = selected ?? 'requester';
  const help = useId();
  return <div className="account-field">
    <label>Access
      <select name="access" value={access} disabled={disabled} aria-describedby={help} aria-label={username ? `Access for ${username}` : undefined}
        onChange={event => onSelect(event.target.value as AccountAccess)}>
        {Object.entries(accessLevels).map(([key, level]) => <option key={key} value={key}>{level.name}</option>)}
      </select>
    </label>
    <small id={help} role="status" className={access === 'requester' ? undefined : 'elevated-access'}>{accessLevels[access].detail}</small>
  </div>;
}

function ShareLink({ link, close }: { link: SetupLink; close: () => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [message, setMessage] = useState('');
  const [copied, setCopied] = useState(false);
  const warning = 'Leave without copying the setup link? You can’t retrieve it later. Revoke it before creating another.';
  useEffect(() => {
    if (copied) return;
    function unload(event: BeforeUnloadEvent) {
      event.preventDefault();
      event.returnValue = true;
    }
    function follow(event: MouseEvent) {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const control = event.target instanceof Element && event.target.closest('a[href]:not([target],[download]), .signout-button');
      if (control && !window.confirm(warning)) {
        event.preventDefault();
        event.stopPropagation();
      }
    }
    function traverse(event: Event) {
      if (event.cancelable && 'navigationType' in event && event.navigationType === 'traverse' && !window.confirm(warning)) {
        event.preventDefault();
      }
    }
    const navigation = (window as Window & { navigation?: EventTarget }).navigation;
    navigation?.addEventListener('navigate', traverse);
    window.addEventListener('beforeunload', unload);
    document.addEventListener('click', follow, true);
    return () => {
      navigation?.removeEventListener('navigate', traverse);
      window.removeEventListener('beforeunload', unload);
      document.removeEventListener('click', follow, true);
    };
  }, [copied]);
  async function copy() {
    try {
      await navigator.clipboard.writeText(link.url);
      setCopied(true);
      setMessage('Setup link copied.');
    } catch {
      input.current?.focus();
      input.current?.select();
      setMessage('Clipboard unavailable. Copy the selected link manually.');
    }
  }
  return <section className="account-invite">
    <h3>Setup link for {link.username}</h3>
    <p>Share privately. Anyone with this link can claim <strong>{accessLevels[link.access].name}</strong> access once before <LocalTime date={link.expiresAt} />.
      Copy it before leaving. You can’t retrieve it after closing.</p>
    <label>Setup link
      <input ref={input} readOnly autoComplete="off" value={link.url} onFocus={event => event.currentTarget.select()}
        onCopy={event => {
          if (event.currentTarget.selectionStart === 0 && event.currentTarget.selectionEnd === link.url.length) setCopied(true);
        }} />
    </label>
    <div className="settings-actions">
      <button className="button button-primary" onClick={copy}>Copy link</button>
      <button className="button button-quiet" onClick={() => { if (copied || window.confirm(warning)) close(); }}>Done</button>
      {message && <span role="status">{message}</span>}
    </div>
  </section>;
}

export function UserSettings({ onPendingChange }: { onPendingChange?: (count: number) => void }) {
  const { data, error, reload } = useResource<AccountDirectory>('/api/accounts');
  const [inviting, setInviting] = useState(false);
  const [inviteAccess, setInviteAccess] = useState<AccountAccess>('requester');
  const [link, setLink] = useState<SetupLink>();
  const [busy, setBusy] = useState('');
  const [failure, setFailure] = useState('');
  const [selections, setSelections] = useState<Record<string, AccountAccess>>({});
  const [message, setMessage] = useState('');
  useEffect(() => {
    if (data) onPendingChange?.(data.pending.length);
  }, [data, onPendingChange]);

  async function invite(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = new FormData(event.currentTarget);
    const username = String(form.get('username')).toLowerCase();
    setBusy('invite');
    setFailure('');
    setMessage('');
    try {
      const { token, expiresAt } = await apiRequest<{ token: string; expiresAt: string }>('/api/accounts/invite', {
        method: 'POST', body: JSON.stringify({ username, access: inviteAccess }),
      });
      const url = new URL('/setup', window.location.origin);
      url.hash = new URLSearchParams({ token }).toString();
      setLink({ username, url: url.href, expiresAt, access: inviteAccess });
      setInviting(false);
      reload();
    } catch (reason) { setFailure(errorMessage(reason)); }
    finally { setBusy(''); }
  }

  async function decide({ id, username }: { id: string; username: string }, action: 'approve' | 'decline' | 'revoke', access?: AccountAccess) {
    if (busy) return;
    setBusy(`${action}:${id}`);
    setFailure('');
    setMessage('');
    function refresh() {
      if (action === 'revoke' && link?.username === username) setLink(undefined);
      setSelections(current => {
        const next = { ...current };
        delete next[id];
        return next;
      });
      reload();
    }
    try {
      await apiRequest(`/api/accounts/${encodeURIComponent(id)}/${action}`, {
        method: 'POST', body: JSON.stringify(action === 'approve' ? { access } : {}),
      });
      setMessage(action === 'revoke' ? `Revoked the setup link for ${username}.` :
        action === 'approve' ? `Approved ${username}.` : `Declined ${username}.`);
      refresh();
    } catch (reason) {
      setFailure(errorMessage(reason));
      if (reason instanceof ApiError && [404, 409, 410].includes(reason.status)) refresh();
    } finally { setBusy(''); }
  }

  return <div className="user-settings">
    <div className="settings-row">
      <h2 className="sr-only">Users</h2>
      {!inviting && !link && <div className="settings-actions">
        <button className="button button-outline" disabled={!data || !!busy}
          onClick={() => { setFailure(''); setMessage(''); reload(); }}>Refresh users</button>
        <button className="button button-primary" disabled={!data || !!busy}
          onClick={() => { setInviteAccess('requester'); setInviting(true); setFailure(''); setMessage(''); }}>Create account</button>
      </div>}
    </div>
    {inviting && <form className="account-invite" onSubmit={invite}>
      <h3>Create account</h3>
      <p>Share a one-time setup link privately. It expires in 24 hours.</p>
      <div className="invite-fields">
        <NewUsername inviting />
        <AccessSelect disabled={!!busy} selected={inviteAccess} onSelect={setInviteAccess} />
      </div>
      <div className="settings-actions">
        <button className="button button-primary" disabled={!!busy}>{busy === 'invite' ? 'Creating…' :
          inviteAccess === 'operator' ? 'Create operator setup link' : 'Create setup link'}</button>
        <button className="button button-quiet" type="button" disabled={!!busy} onClick={() => { setInviting(false); setFailure(''); }}>Cancel</button>
      </div>
    </form>}
    {link && <ShareLink link={link} close={() => setLink(undefined)} />}
    {failure && <p className="notice notice-error" role="alert">{failure}</p>}
    {message && <p className="notice notice-success" role="status">{message}</p>}
    {error && <p role="alert">{error} <button className="button button-outline" onClick={reload}>Retry</button></p>}
    {!data && !error && <p role="status">Loading users…</p>}
    {data && <>
      <h3>Pending requests</h3>
      {data.pending.length ? <p>Check the username and request code privately. Approve only if both match.
        For a missing or different code, decline the request and create a setup link with a new username.</p>
        : <p className="quiet">No requests waiting for approval.</p>}
      {data.pending.map(request => <form className="account-row pending-request" key={request.id} aria-label={`Request from ${request.username}`}
        onSubmit={event => {
          event.preventDefault();
          void decide(request, 'approve', new FormData(event.currentTarget).get('access') as AccountAccess);
        }}>
        <div><strong>{request.username}</strong><small>Code: {request.id.slice(0, 8)}</small><small>Requested <LocalTime date={request.createdAt} /></small></div>
        <AccessSelect username={request.username} disabled={!!busy} selected={selections[request.id]}
          onSelect={access => setSelections(current => ({ ...current, [request.id]: access }))} />
        <div className="settings-actions">
          <button className="button button-primary" disabled={!!busy}>{busy === `approve:${request.id}` ? 'Approving…' :
            selections[request.id] === 'operator' ? 'Approve as operator' : 'Approve'}</button>
          <button className="button button-quiet" disabled={!!busy} type="button" onClick={() => decide(request, 'decline')}>
            {busy === `decline:${request.id}` ? 'Declining…' : 'Decline'}
          </button>
        </div>
      </form>)}
      <h3>Outstanding invitations</h3>
      {data.invitations.length ? <p>Lost a link or sent it to the wrong person? Revoke it before issuing a replacement. If already claimed, ask the server administrator to disable the account.</p>
        : <p className="quiet">No unused setup links.</p>}
      {data.invitations.map(invitation => <div className="account-row" key={invitation.id} role="group" aria-label={`Invitation for ${invitation.username}`}>
        <div><strong>{invitation.username}</strong><small>Expires <LocalTime date={invitation.expiresAt} /></small></div>
        <span>{accessLevels[invitation.access].name}</span>
        <button className="button button-outline" disabled={!!busy} onClick={() => decide(invitation, 'revoke')}>
          {busy === `revoke:${invitation.id}` ? 'Revoking…' : 'Revoke'}
        </button>
      </div>)}
      <h3>Accounts</h3>
      <p className="quiet">Only a server administrator can reset passwords, sign someone out everywhere, or disable and re-enable accounts. These actions require the command line on the server.</p>
      {data.users.map(user => <div className="account-row" key={user.id}>
        <strong>{user.username}</strong>
        <span>{accessLevels[user.access].name}</span>
        <span className={user.disabled ? 'elevated-access' : 'quiet'}>{user.disabled ? 'Disabled' : 'Active'}</span>
      </div>)}
    </>}
  </div>;
}
