import { useEffect, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import type { HouseholdUser, ImportMatch, ImportPage, ImportRequest, ImportSource, ImportStatus, SubmitImport } from '@print-pantry/contracts';
import { ImportIntake } from './ImportIntake.js';
import { ApiError as ImportApiError, apiRequest as request, errorMessage as message } from './api.js';
import { defaultIntent, preferenceName, PrintChoices, usePrintSettings } from './PrintChoices.js';
import { useSubmissionKey } from './useSubmissionKey.js';

const labels: Record<ImportStatus, string> = {
  submitted: 'Submitted',
  awaiting_files: 'Awaiting files',
  ready_for_review: 'Ready for review',
  publishing: 'Publishing',
  catalog_pending: 'Catalog registration pending',
  imported: 'Imported',
  declined: 'Declined',
  canceled: 'Canceled',
};

function WebsiteLink({ url }: { url: string }) {
  try {
    if (!['http:', 'https:'].includes(new URL(url).protocol)) return null;
  } catch {
    return null;
  }
  return <a className="button button-outline button-small" href={url} rel="noreferrer" target="_blank">Open website<span className="sr-only"> (opens in a new tab)</span></a>;
}

function SourceMetadata({ source }: { source: ImportSource }) {
  return <p className="quiet small-note import-source">
    {source.provider}
    {source.modelId && <> · Model ID: {source.modelId}</>}
    {source.profileId && <> · Profile ID: {source.profileId}</>}
  </p>;
}

function AddPrint({ onSubmitted }: { onSubmitted: (result: { request: ImportRequest; joined: boolean }, intent: 'print' | 'save') => void }) {
  const location = useLocation();
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (location.hash === '#add') heading.current?.focus();
  }, [location.hash]);
  const [url, setUrl] = useState('');
  const [intent, setIntent] = useState<'print' | 'save'>('print');
  const [print, setPrint] = useState(defaultIntent);
  const settings = usePrintSettings();
  const [projectId, setProjectId] = useState('');
  const [title, setTitle] = useState('');
  const [notes, setNotes] = useState('');
  const [match, setMatch] = useState<ImportMatch | null>(null);
  const [allowExisting, setAllowExisting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const { keyFor, clear } = useSubmissionKey();
  const preview = useRef<HTMLDivElement>(null);
  const payload = { url: url.trim(), intent, ...(intent === 'print' ? { print, ...(projectId ? { projectId } : {}) } : {}), ...(title.trim() ? { title: title.trim() } : {}), ...(notes.trim() ? { notes: notes.trim() } : {}) };
  const form = useRef<HTMLFormElement>(null);

  async function check() {
    setBusy(true);
    setError('');
    setMatch(null);
    setAllowExisting(false);
    try {
      const result = await request<ImportMatch>('/api/imports/check', { method: 'POST', body: JSON.stringify({ url: payload.url }) });
      setMatch(result);
      const matches = result.projects.filter(p => p.available && p.storageKind !== 'legacy');
      setProjectId(matches.length === 1 ? matches[0].id : '');
      preview.current?.focus();
    } catch (reason) {
      setError(message(reason));
    } finally {
      setBusy(false);
    }
  }

  async function submit() {
    if (!form.current?.reportValidity() || !match || (match.projects.length > 0 && !allowExisting && !(intent === 'print' && projectId))) return;
    setBusy(true);
    setError('');
    const body: SubmitImport = { ...payload, submissionKey: keyFor(payload) };
    try {
      const result = await request<{ request: ImportRequest; joined: boolean }>('/api/imports', { method: 'POST', body: JSON.stringify(body) });
      setUrl('');
      setTitle('');
      setNotes('');
      setPrint(defaultIntent); setProjectId(''); setIntent('print');
      setMatch(null);
      setAllowExisting(false);
      clear();
      onSubmitted(result, intent);
    } catch (reason) {
      if (reason instanceof ImportApiError && reason.status === 409) settings.reload();
      setError(message(reason));
    } finally {
      setBusy(false);
    }
  }

  return <section id="add" className="import-add info-card" aria-labelledby="add-print-heading">
    <h2 id="add-print-heading" ref={heading} tabIndex={-1}>Add a model link</h2>
    <p className="quiet small-note">{intent === 'print'
      ? 'An operator will confirm the files. You won’t need to request the print again.'
      : 'An operator will review the link for the library. No print will be requested.'}</p>
    <form ref={form} className="import-form" onSubmit={(event) => { event.preventDefault(); void check(); }}>
      <label>Source URL<input required type="url" value={url} disabled={busy} onChange={(event) => { setUrl(event.target.value); setMatch(null); setAllowExisting(false); }} /></label>
      <label>Title (optional)<input value={title} disabled={busy} maxLength={256} onChange={(event) => setTitle(event.target.value)} /></label>
      <fieldset disabled={busy}><legend>What would you like?</legend><div className="choice-list">
        <label><input type="radio" name="link-intent" checked={intent === 'print'} onChange={() => setIntent('print')} />Request a print</label>
        <label><input type="radio" name="link-intent" checked={intent === 'save'} onChange={() => setIntent('save')} />Save to library only</label>
      </div>{intent === 'print' && <PrintChoices settings={settings} value={print} onChange={setPrint} />}</fieldset>
      <label>Notes (optional)<textarea value={notes} disabled={busy} maxLength={2000} rows={3} onChange={(event) => setNotes(event.target.value)} /></label>
      <button className={`button ${match ? 'button-outline' : 'button-primary'}`} disabled={busy} type="submit">{busy ? 'Please wait…' : 'Check source'}</button>
    </form>
    {error && <p className="notice notice-error" role="alert">{error}</p>}
    <div ref={preview} tabIndex={-1}>
      {match && <section className="import-match" aria-labelledby="source-check-heading">
        <h3 id="source-check-heading">Source checked</h3>
        <WebsiteLink url={match.source.url} />
        <SourceMetadata source={match.source} />
        {match.projects.length > 0 && <>
          <p>This source matches the library. View a project before requesting another import:</p>
          <ul>{match.projects.map((project) => <li key={project.id}>{project.storageKind === 'legacy' ?
            <>{project.name} — legacy, migration required</> : <><Link to={`/projects/${encodeURIComponent(project.id)}`}>View {project.name}</Link>{!project.available && ' — unavailable'}</>}</li>)}</ul>
          {intent === 'print' && match.projects.some(p => p.available && p.storageKind !== 'legacy') ? <label>Library project<select value={projectId} onChange={e => setProjectId(e.target.value)}><option value="">Choose matching project</option>{match.projects.filter(p => p.available && p.storageKind !== 'legacy').map(p => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
            : <label className="import-existing"><input type="checkbox" checked={allowExisting} disabled={busy} onChange={(event) => setAllowExisting(event.target.checked)} />Submit anyway: I need different or missing files.</label>}
        </>}
        {match.pending && !(intent === 'print' && projectId) && <p className="notice notice-success">An active import is already {labels[match.pending.status].toLowerCase()}. Submitting will join that shared import, preserving your source link and notes. An operator’s decision affects everyone following it.</p>}
        {!match.pending && match.projects.length === 0 && <p>No matching library project or active import found.</p>}
        <button className="button button-primary" type="button" disabled={busy || (match.projects.length > 0 && !allowExisting && !(intent === 'print' && projectId))} onClick={() => void submit()}>{intent === 'print' && projectId ? 'Request matched project' : match.pending ? 'Join existing import' : 'Submit import'}</button>
      </section>}
    </div>
  </section>;
}

type SharedDecision = { action: 'decline' | 'cancel'; expectedRevision: number; expectedMembershipVersion: string };

function ImportCard({ item, user, onChanged }: { item: ImportRequest; user: HouseholdUser; onChanged: () => void }) {
  const operator = user.role === 'operator';
  const [detail, setDetail] = useState(item);
  const [pending, setPending] = useState<SharedDecision>();
  const confirm = pending?.expectedRevision === detail.revision && pending.expectedMembershipVersion === detail.membershipVersion
    ? pending : undefined;
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const active = ['submitted', 'awaiting_files', 'ready_for_review'].includes(detail.status);
  useEffect(() => { setDetail(item); }, [item]);

  async function loadSubmissions() {
    const cursor = detail.nextSubmissions;
    if (!cursor || busy) return;
    setBusy(true);
    setError('');
    try {
      const result = await request<{ request: ImportRequest }>(
        `/api/imports/${encodeURIComponent(detail.id)}?submissions=${encodeURIComponent(cursor)}`);
      setDetail(current => current.nextSubmissions === cursor && current.revision === result.request.revision
        ? { ...result.request, submissions: [...current.submissions, ...result.request.submissions] }
        : current);
      if (detail.revision !== result.request.revision) onChanged();
    } catch (reason) {
      setError(message(reason));
      if (reason instanceof ImportApiError && reason.status === 409) onChanged();
    } finally { setBusy(false); }
  }

  function review(action: SharedDecision['action']) {
    if (!note.trim()) {
      setError('A note is required to decline or cancel an import.');
      return;
    }
    if (!detail.membershipVersion) {
      setError('Refresh imports to review everyone affected before confirming.');
      return;
    }
    setError('');
    setPending({ action, expectedRevision: detail.revision, expectedMembershipVersion: detail.membershipVersion });
  }

  async function decide(decision: SharedDecision | { action: 'accept'; expectedRevision: number }) {
    if (decision.action !== 'accept' && !note.trim()) {
      setError('A note is required to decline or cancel an import.');
      return;
    }
    setPending(undefined);
    setBusy(true);
    setError('');
    try {
      const result = await request<{ request: ImportRequest }>(`/api/imports/${encodeURIComponent(detail.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ ...decision, ...(note.trim() ? { note: note.trim() } : {}) }),
      });
      setDetail(result.request);
      setNote('');
      onChanged();
    } catch (reason) {
      if (reason instanceof ImportApiError && reason.status === 409) {
        setError(`This import changed. Refreshing its latest state; review it before trying again. ${message(reason)}`);
        try {
          const latest = await request<{ request: ImportRequest }>(`/api/imports/${encodeURIComponent(detail.id)}`);
          setDetail(latest.request);
          onChanged();
        } catch {
          setError(`This import changed and could not be refreshed. Refresh imports before trying again. ${message(reason)}`);
        }
      } else {
        setError(message(reason));
      }
    } finally {
      setBusy(false);
    }
  }

  return <article className="request-card import-card" aria-label={detail.title || detail.source.canonicalUrl}>
    <header className="request-card-header">
      <h3>{detail.title || detail.source.canonicalUrl}</h3>
      <span className={`request-status status-${detail.status}`}>{labels[detail.status]}</span>
    </header>
    <WebsiteLink url={detail.source.url} />
    <SourceMetadata source={detail.source} />
    {detail.projectId && <p><Link to={`/projects/${encodeURIComponent(detail.projectId)}`}>View library project</Link></p>}
    <p className="quiet small-note">Submitted <time dateTime={detail.createdAt}>{new Date(detail.createdAt).toLocaleString()}</time></p>
    {detail.status === 'awaiting_files' && <p className="small-note">Accepted for manual file intake. An operator can upload files, then explicitly process and review them.</p>}
    {operator && ['awaiting_files', 'ready_for_review', 'publishing', 'catalog_pending', 'imported'].includes(detail.status) && <ImportIntake operatorId={user.id} item={detail} onChanged={onChanged} />}
    <details className="request-history">
      <summary>{operator ? 'Household submissions and history' : 'Your submissions and import history'}</summary>
      <ul className="import-submissions">{detail.submissions.map((entry) => <li key={entry.id}>
        <strong>{entry.requester.username}</strong>{entry.title && <p>{entry.title}</p>}
        <p>{entry.print ? `${entry.print.quantity} requested · ${preferenceName(entry.print.preference, entry.print.swatch)}` : 'Save to library only'}</p>
        {entry.profileId && <p>Profile {entry.profileId}</p>}
        {entry.print?.variantNote && <p>{entry.print.variantNote}</p>}
        {entry.notes && <p className="import-notes">{entry.notes}</p>}
        <WebsiteLink url={entry.sourceUrl} />
      </li>)}</ul>
      {detail.nextSubmissions && <button type="button" className="button button-outline" disabled={busy}
        onClick={() => void loadSubmissions()}>Load more submissions</button>}
      <ol>{detail.history.map((entry) => <li key={entry.id}>{labels[entry.status]} · {entry.actor.username} · <time dateTime={entry.createdAt}>{new Date(entry.createdAt).toLocaleString()}</time>{entry.note && <p className="import-notes">{entry.note}</p>}</li>)}</ol>
    </details>
    {operator && active && <>
      <label className="operator-note">Decision note (required for decline or cancel)<textarea value={note} disabled={busy} maxLength={2000} rows={2} onChange={(event) => setNote(event.target.value)} /></label>
      <p className="quiet small-note">{detail.nextSubmissions
        ? 'Open household submissions and load all remaining submissions before declining or canceling.'
        : 'Decisions apply to this shared import and everyone following it.'}</p>
      {pending && !confirm && <p role="alert">This import changed. Review the submissions before confirming again.</p>}
      {confirm ? <div className="request-actions" role="group" aria-label="Confirm shared decision">
        <p>This will {confirm.action} the import for everyone following it, including {Array.from(new Set(detail.submissions.map(s => s.requester.username))).join(', ')}.</p>
        <button className="button button-primary" disabled={busy} onClick={() => void decide(confirm)}>Confirm {confirm.action}</button>
        <button className="button button-quiet" disabled={busy} onClick={() => setPending(undefined)}>Go back</button>
      </div> : <div className="request-actions">
        {detail.status === 'submitted' && <button className="button button-primary" disabled={busy} type="button" onClick={() => void decide({ action: 'accept', expectedRevision: detail.revision })}>Accept — Awaiting files</button>}
        <button className="button button-outline" disabled={busy || !!detail.nextSubmissions} type="button" onClick={() => review('decline')}>Decline import</button>
        <button className="button button-quiet" disabled={busy || !!detail.nextSubmissions} type="button" onClick={() => review('cancel')}>Cancel import for everyone</button>
      </div>}
    </>}
    {error && <p className="notice notice-error" role="alert">{error}</p>}
  </article>;
}

export function ImportQueue({ user }: { user: HouseholdUser }) {
  const [page, setPage] = useState(1);
  const [data, setData] = useState<ImportPage | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState<{ message: string; trackPrint: boolean }>();
  const [refresh, setRefresh] = useState(0);
  const operator = user.role === 'operator';

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError('');
    request<ImportPage>(`/api/imports?page=${page}&pageSize=12`, { signal: controller.signal })
      .then((result) => { if (!controller.signal.aborted) setData(result); })
      .catch((reason: unknown) => { if (!controller.signal.aborted) setError(message(reason)); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [page, refresh]);

  return <main className="content-wrap requests-page import-page">
    <div className="requests-heading">
      <h1>Imports</h1>
      <button className="button button-outline" disabled={loading} type="button" onClick={() => setRefresh((value) => value + 1)}>Refresh imports</button>
    </div>
    <AddPrint onSubmitted={(result, intent) => {
      const print = intent === 'print';
      const message = print && result.request.status === 'imported' ? 'Matched to the library. Your print is awaiting file selection.'
        : result.joined ? 'You are following the existing import. Your source link and notes were saved.' : 'Import submitted for operator review.';
      const awaitingImport = operator && print && result.request.status !== 'imported';
      setSuccess({
        message: awaitingImport ? `${message} The print will appear in Queue after publication.` : message,
        trackPrint: print && !awaitingImport,
      });
      setPage(1);
      setRefresh((value) => value + 1);
    }} />
    {success && <div className="notice notice-success" role="status"><p>{success.message}</p>
      {success.trackPrint && <Link to={operator ? '/queue' : '/requests'}>Track your print</Link>}</div>}
    <section className="request-list-section" aria-labelledby="imports-list-heading" aria-busy={loading}>
      <div className="section-heading"><h2 id="imports-list-heading">{operator ? 'Household imports' : 'Your imports'}</h2>{data && <span className="quiet">{data.total} total</span>}</div>
      {error && <p className="notice notice-error" role="alert">{error}</p>}
      {loading && <p role="status">Loading imports…</p>}
      {!loading && !error && data?.items.length === 0 && <p className="empty-note">No imports yet. Add a model link above to get started.</p>}
      {!error && data?.page === page && <div className="request-list">{data.items.map((item) => <ImportCard key={item.id} item={item} user={user} onChanged={() => setRefresh((value) => value + 1)} />)}</div>}
      <nav className="import-pagination" aria-label="Import pages">
        <button className="button button-outline" disabled={loading || page === 1} type="button" onClick={() => setPage((value) => value - 1)}>Previous imports</button>
        <span>Page {page}</span>
        <button className="button button-outline" disabled={loading || !data || page * data.pageSize >= data.total} type="button" onClick={() => setPage((value) => value + 1)}>Next imports</button>
      </nav>
    </section>
  </main>;
}
