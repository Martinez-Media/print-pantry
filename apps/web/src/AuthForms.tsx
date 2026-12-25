import { useLayoutEffect, useState, type ReactNode } from 'react';
import { apiRequest, errorMessage } from './api.js';

function AuthCard({ title, children }: { title: string; children: ReactNode }) {
  return <main className="login-shell">
    <a className="brand" href="/" aria-label="Print Pantry home">
      <span className="brand-mark" aria-hidden="true">P</span>
      <span>Print Pantry</span>
    </a>
    <section className="login-card" aria-labelledby="login-heading">
      <h1 id="login-heading">{title}</h1>
      {children}
    </section>
  </main>;
}

export function NewUsername({ inviting = false }: { inviting?: boolean }) {
  return <div className="account-field">
    <label>Username
      <input name="username" autoComplete={inviting ? 'off' : 'username'} autoCapitalize="none" spellCheck={false}
        required pattern={String.raw`[A-Za-z][A-Za-z0-9._\-]{2,31}`} aria-describedby="username-help" />
    </label>
    <small id="username-help">Start with a letter. Use 3–32 letters, numbers, dots, underscores or hyphens.</small>
  </div>;
}

function NewPassword() {
  return <div className="account-field">
    <label>Password
      <input name="password" autoComplete="new-password" type="password" required minLength={12} aria-describedby="password-help" />
    </label>
    <small id="password-help">Use at least 12 characters.</small>
  </div>;
}

function Signup({ back }: { back: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [code, setCode] = useState('');
  const [copyMessage, setCopyMessage] = useState('');

  async function copyCode() {
    try {
      await navigator.clipboard.writeText(code);
      setCopyMessage('Request code copied.');
    } catch {
      setCopyMessage('Select the code above and copy it manually.');
    }
  }

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setError('');
    try {
      const receipt = await apiRequest<{ code: string }>('/api/auth/signup', { method: 'POST',
        body: JSON.stringify({ username: form.get('username'), password: form.get('password') }) });
      setCode(receipt.code);
    } catch (reason) { setError(errorMessage(reason)); }
    finally { setBusy(false); }
  }

  return <AuthCard title={code ? 'Request received' : 'Request access'}>
    {code ? <>
      <p role="status">For operator approval, share your username and this request code privately:
        <strong className="signup-code">{code}</strong>{copyMessage}</p>
      <button className="button button-primary button-wide login-note" onClick={copyCode}>Copy code</button>
      <p className="signup-recovery">Save the code before leaving. If you lose it or it doesn’t match, ask your operator for a private setup link with a new username.</p>
    </> : <>
      <p>Choose your sign-in details. A household operator must approve your request before you can sign in.</p>
      <form className="login-form" onSubmit={submit}>
        <NewUsername />
        <NewPassword />
        {error && <p className="notice notice-error" role="alert">{error}</p>}
        <button className="button button-primary" disabled={busy}>{busy ? 'Sending…' : 'Send request'}</button>
      </form>
    </>}
    <button className="button button-quiet button-wide login-note" disabled={busy} onClick={back}>Back to sign in</button>
  </AuthCard>;
}

export function LoginForm({ onLogin, busy, error, clearError }: {
  onLogin: (username: string, password: string, remember: boolean) => Promise<void>;
  busy: boolean;
  error: string;
  clearError: () => void;
}) {
  const [signup, setSignup] = useState(false);
  if (signup) return <Signup back={() => setSignup(false)} />;
  return <AuthCard title="Welcome to the pantry">
    <p>Sign in to browse your household’s print projects.</p>
    <form className="login-form" onSubmit={event => {
      event.preventDefault();
      const form = new FormData(event.currentTarget);
      void onLogin(String(form.get('username')).trim(), String(form.get('password')), form.has('remember'));
    }}>
      <label>Username<input autoComplete="username" name="username" required /></label>
      <label>Password<input autoComplete="current-password" name="password" required type="password" /></label>
      <div className="account-field">
        <label className="remember-device"><input type="checkbox" name="remember" aria-describedby="remember-help" />
          Remember this personal device</label>
        <small id="remember-help">Stay signed in for up to 30 days on request-only accounts. Leave unchecked on shared devices.</small>
      </div>
      {error && <p className="notice notice-error" role="alert">{error}</p>}
      <button className="button button-primary" disabled={busy}>{busy ? 'Signing in…' : 'Sign in'}</button>
    </form>
    <button className="button button-quiet button-wide login-note" disabled={busy}
      onClick={() => { clearError(); setSignup(true); }}>Request access</button>
    <details className="login-recovery">
      <summary>Lost your request code or password?</summary>
      <p>For a lost code, ask your operator for a private setup link with a new username. Requesting access again won’t recover your code.</p>
      <p>For a forgotten password, ask the server administrator to reset it.</p>
    </details>
  </AuthCard>;
}

function readToken() {
  return new URLSearchParams(window.location.hash.slice(1)).get('token');
}

export function SetupPage() {
  const [invitation, setInvitation] = useState(() => ({ token: readToken(), version: 0 }));

  // Read before scrubbing so Strict Mode's second render still has the fragment.
  useLayoutEffect(() => {
    window.history.replaceState(null, '', '/setup');
    function replaceInvitation() {
      const token = readToken();
      window.history.replaceState(null, '', '/setup');
      setInvitation(previous => ({ token, version: previous.version + 1 }));
    }
    window.addEventListener('hashchange', replaceInvitation);
    return () => window.removeEventListener('hashchange', replaceInvitation);
  }, []);

  return <SetupForm key={invitation.version} token={invitation.token}
    clearToken={() => setInvitation(current => current === invitation ? { ...current, token: null } : current)} />;
}

function SetupForm({ token, clearToken }: { token: string | null; clearToken: () => void }) {
  const [username, setUsername] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!token || busy) return;
    const password = new FormData(event.currentTarget).get('password');
    setBusy(true);
    setError('');
    try {
      const result = await apiRequest<{ username: string }>('/api/auth/setup', {
        method: 'POST', body: JSON.stringify({ token, password }),
      });
      clearToken();
      setUsername(result.username);
    } catch (reason) { setError(errorMessage(reason)); }
    finally { setBusy(false); }
  }

  return <AuthCard title={username ? 'Password set' : 'Set your password'}>
    {username ? <p role="status">Sign in as <strong>{username}</strong> with your new password.</p> :
      !token ? <p role="alert">Open the full setup link from your operator or ask for a new one.</p> : <>
        <p>This link works once. Choose a password to finish setting up your account.</p>
        <form className="login-form" onSubmit={submit}>
          <NewPassword />
          {error && <p className="notice notice-error" role="alert">{error} If the link expired or was already used, contact your operator.</p>}
          <button className="button button-primary" disabled={busy}>{busy ? 'Saving…' : 'Set password'}</button>
        </form>
      </>}
    <a className="button button-quiet button-wide login-note" href={username ? '/sign-in' : '/'}>{username ? 'Sign in' : 'Back to sign in'}</a>
  </AuthCard>;
}
