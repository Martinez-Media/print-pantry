import { useEffect, useLayoutEffect, useState, type ReactNode } from 'react';
import type { SessionUser } from '@print-pantry/contracts';
import { guardSession } from './api.js';

export function SessionGate({ user, children, busy, error, resume, leave }: {
  user: SessionUser; children: ReactNode; busy: boolean; error: string;
  resume: (password: string) => Promise<boolean>; leave: () => void;
}) {
  const [reason, prompt] = useState<'expired' | 'recent' | 'changed'>();
  const [updated, setUpdated] = useState(false);
  const [resumed, setResumed] = useState(false);
  useLayoutEffect(() => guardSession({ id: user.id, prompt }), [user]);

  useEffect(() => {
    const script = document.querySelector<HTMLScriptElement>('script[type="module"][src^="/assets/"]');
    if (!script) return;
    const controller = new AbortController();
    let checked = 0;
    async function checkRelease() {
      if (document.hidden || Date.now() - checked < 60_000) return;
      checked = Date.now();
      try {
        const response = await fetch('/', { cache: 'no-store', signal: controller.signal });
        if (!response.ok) return;
        const html = await response.text();
        const current = new DOMParser().parseFromString(html, 'text/html')
          .querySelector('script[type="module"][src^="/assets/"]')?.getAttribute('src');
        if (current && current !== script?.getAttribute('src')) setUpdated(true);
      } catch (err) {
        if (!controller.signal.aborted) console.warn('Could not check for a newer Print Pantry version.', err);
      }
    }
    document.addEventListener('visibilitychange', checkRelease);
    window.addEventListener('focus', checkRelease);
    return () => {
      controller.abort();
      document.removeEventListener('visibilitychange', checkRelease);
      window.removeEventListener('focus', checkRelease);
    };
  }, []);

  return <>
    {reason && <main className="login-shell">
      <section className="login-card" aria-labelledby="resume-title">
        <h1 id="resume-title">{reason === 'recent' ? 'Confirm your identity' : reason === 'changed' ? 'Account changed' : 'Sign in again'}</h1>
        <p>{reason === 'recent' ? 'Changing access or provider settings needs a recent sign-in.' :
          reason === 'changed' ? 'Another account is signed in. Sign back in to resume this task.' :
            'Your session ended. Stay in this tab to resume.'} Nothing will be submitted automatically.</p>
        <form className="login-form" onSubmit={async event => {
          event.preventDefault();
          if (busy) return;
          const password = String(new FormData(event.currentTarget).get('password'));
          if (await resume(password)) { prompt(undefined); setResumed(true); }
        }}>
          <label>Username<input name="username" autoComplete="username" readOnly value={user.username} /></label>
          <label>Password<input name="password" type="password" autoFocus autoComplete="current-password" required /></label>
          {error && <p role="alert" className="notice notice-error">{error}</p>}
          <button className="button button-primary" disabled={busy}>Resume my work</button>
          <button className="button button-quiet" type="button" disabled={busy} onClick={leave}>Discard this task and leave</button>
        </form>
      </section>
    </main>}
    <div hidden={!!reason}>
      {updated && <p role="status" className="global-notice">A new version is available. Save your work, then refresh this page.</p>}
      {resumed && <div className="global-notice" role="status">Signed back in. Review your work before trying again.{' '}
        <button className="text-button" onClick={() => setResumed(false)}>Dismiss</button></div>}
      {children}
    </div>
  </>;
}
