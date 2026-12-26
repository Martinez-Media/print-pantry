import { useEffect, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import type { HouseholdUser, ImportDecision, ImportIntakeResult, ImportMatch, ImportPage, ImportRequest, ImportSource, ImportStatus, SubmitImport } from '@print-pantry/contracts';
import { fileTitle, ImportIntake, initialMetadata, intakeMessage, prepareForReview } from './ImportIntake.js';
import { ApiError as ImportApiError, apiRequest as request, errorMessage as message } from './api.js';
import { defaultIntent, preferenceName, PrintChoices, usePrintSettings } from './PrintChoices.js';
import { useSubmissionKey } from './useSubmissionKey.js';
import { useImportOperation } from './useImportOperation.js';
import './model-links.css';

const labels: Record<ImportStatus, string> = {
  submitted: 'Submitted',
  awaiting_files: 'Awaiting files',
  ready_for_review: 'Ready for review',
  publishing: 'Publishing',
  catalog_pending: 'Finishing publication',
  imported: 'In library',
  declined: 'Declined',
  canceled: 'Canceled',
};

function WebsiteLink({ url }: { url: string }) {
  if (!url) return null;
  try {
    if (!['http:', 'https:'].includes(new URL(url).protocol)) return null;
  } catch {
    return null;
  }
  return <a className="button button-outline button-small" href={url} rel="noreferrer" target="_blank">Open website<span className="sr-only"> (opens in a new tab)</span></a>;
}

function SourceMetadata({ source }: { source: ImportSource }) {
  if (source.provider === 'local') return <p className="quiet small-note">Local files</p>;
  return <p className="quiet small-note import-source">
    {source.provider}
    {source.modelId && <> · Model ID: {source.modelId}</>}
    {source.profileId && <> · Profile ID: {source.profileId}</>}
  </p>;
}

function linkTitle(value: string) {
  if (!value.trim()) return '';
  try {
    const url = new URL(value);
    const slug = url.pathname.match(/\/models?\/\d+-([^/]+)/i)?.[1] ?? url.pathname.match(/\/3d-model\/([^/]+)-\d+\/?$/i)?.[1];
    return slug ? decodeURIComponent(slug).replace(/[-_]+/g, ' ').trim().slice(0, 256) : '';
  } catch (error) {
    if (error instanceof TypeError || error instanceof URIError) return '';
    throw error;
  }
}

type Submission = { request: ImportRequest; joined: boolean; submissionId: string };
type Prepared = { item: ImportRequest; initial: ImportIntakeResult };

function AddPrint({ user, onSubmitted, onPrepared }: {
  user: HouseholdUser;
  onSubmitted: (result: Submission, intent: 'print' | 'save') => void;
  onPrepared: (review: Prepared) => void;
}) {
  const operator = user.role === 'operator';
  const location = useLocation();
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (location.hash === '#add') heading.current?.focus();
  }, [location.hash]);
  const [url, setUrl] = useState('');
  const [intent, setIntent] = useState<'print' | 'save'>(operator ? 'save' : 'print');
  const [print, setPrint] = useState(defaultIntent);
  const settings = usePrintSettings();
  const [projectId, setProjectId] = useState('');
  const [title, setTitle] = useState('');
  const [suggestion, setSuggestion] = useState('');
  const [titleStatus, setTitleStatus] = useState('');
  const lookup = useRef<AbortController | null>(null);
  const [files, setFiles] = useState<File[]>([]);
  const uploadKeys = useRef(new Map<File, string>());
  const [started, setStarted] = useState<Submission>();
  const readyForUploads = useRef(false);
  const [stage, setStage] = useState('');
  const { busy: preparing, run } = useImportOperation(undefined, user.id);
  const quick = operator && intent === 'save' && (files.length > 0 || !!started);
  const fromFile = quick ? fileTitle(files[0]) : '';
  const name = started?.request.title || title.trim() || suggestion || fromFile;
  const hint = title.trim() || started ? '' : titleStatus || (suggestion ? 'Suggested from the link' : fromFile ? 'Suggested from the filename' : '');
  useEffect(() => () => lookup.current?.abort(), []);
  const [notes, setNotes] = useState('');
  const [match, setMatch] = useState<ImportMatch | null>(null);
  const [allowExisting, setAllowExisting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const { keyFor, clear } = useSubmissionKey();
  const preview = useRef<HTMLDivElement>(null);
  const payload = { url: url.trim(), intent, ...(intent === 'print' ? { print, ...(projectId ? { projectId } : {}) } : {}), ...(name ? { title: name } : {}), ...(notes.trim() ? { notes: notes.trim() } : {}) };
  const form = useRef<HTMLFormElement>(null);

  async function suggestTitle() {
    if (!url.trim() || title || lookup.current || started || !form.current?.querySelector('input[type=url]')?.matches(':valid')) return;
    const controller = new AbortController();
    lookup.current = controller;
    setTitleStatus('Looking up the title…');
    try {
      const result = await request<{ title: string | null }>('/api/imports/title', {
        method: 'POST', signal: controller.signal, body: JSON.stringify({ url: url.trim() }),
      });
      if (!controller.signal.aborted) {
        if (result.title) setSuggestion(result.title);
        setTitleStatus(result.title ? 'Title from the public model page' : '');
      }
    } catch {
      if (!controller.signal.aborted) setTitleStatus('Page title unavailable. Check the suggested name or enter your own.');
    }
  }

  function reset() {
    lookup.current?.abort();
    lookup.current = null;
    setUrl(''); setTitle(''); setSuggestion(''); setTitleStatus(''); setNotes('');
    setPrint(defaultIntent); setProjectId(''); setIntent(operator ? 'save' : 'print');
    setMatch(null); setAllowExisting(false); setFiles([]); setStarted(undefined);
    uploadKeys.current.clear();
    readyForUploads.current = false;
    form.current?.reset();
    clear();
  }

  function prepare() {
    setError('');
    lookup.current?.abort();
    setTitleStatus('');
    void run(async signal => {
      const headers = { 'X-Expected-Operator': user.id };
      let submission = started;
      if (!submission) {
        setStage('Checking the library…');
        const local = !payload.url;
        const body = local ? { title: name, notes: payload.notes } : { ...payload, startReview: true };
        try {
          submission = await request<Submission>(local ? '/api/imports/local' : '/api/imports', {
            method: 'POST', headers, signal, body: JSON.stringify({ ...body, submissionKey: keyFor(body) }),
          });
        } catch (reason) {
          if (local || !(reason instanceof ImportApiError) || reason.status !== 409) throw reason;
          const result = await request<ImportMatch>('/api/imports/check', { method: 'POST', signal, body: JSON.stringify({ url: payload.url }) });
          signal.throwIfAborted();
          if (!result.projects.length && !result.pending) throw reason;
          setMatch(result);
          setAllowExisting(false);
          return;
        }
        signal.throwIfAborted();
        if (submission.request.status !== 'awaiting_files' || submission.request.revision !== 1) throw new Error('This project has changed. Open it below to continue.');
        setStarted(submission);
      }
      const savedSubmission = submission;
      const item = savedSubmission.request;
      const initial = await prepareForReview(`/api/imports/${encodeURIComponent(item.id)}`, user.id, item.revision,
        readyForUploads.current, initialMetadata(item.title || name), files, uploadKeys.current, signal, setStage,
        (next, file) => {
          readyForUploads.current = true;
          if (file) setFiles(remaining => remaining.filter(f => f !== file));
          setStarted({ ...savedSubmission, request: { ...item, revision: next.revision } });
        });
      return { item: { ...item, revision: initial.revision, status: 'ready_for_review' as const }, initial };
    }, review => {
      if (!review) return;
      reset();
      onPrepared(review);
    }, reason => setError(intakeMessage(reason)));
  }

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
    } catch (reason) {
      setError(message(reason));
    } finally {
      setBusy(false);
    }
  }

  async function submit() {
    if (!form.current?.reportValidity() || !match || (match.projects.length > 0 && !allowExisting && !(intent === 'print' && projectId))) return;
    lookup.current?.abort();
    setTitleStatus('');
    setBusy(true);
    setError('');
    const body: SubmitImport = { ...payload, submissionKey: keyFor(payload) };
    try {
      const result = await request<Submission>('/api/imports', { method: 'POST', body: JSON.stringify(body) });
      reset();
      onSubmitted(result, intent);
    } catch (reason) {
      if (reason instanceof ImportApiError && reason.status === 409) settings.reload();
      setError(message(reason));
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => { if (match) preview.current?.focus(); }, [match]);
  const submitLabel = intent === 'print'
    ? projectId ? 'Request matched project' : match?.pending ? 'Join and request a print' : 'Submit print request'
    : match?.pending ? 'Join existing import' : operator ? 'Save link for later' : 'Suggest for the library';
  return <section id="add" className="import-add info-card" aria-labelledby="add-print-heading">
    <h2 id="add-print-heading" ref={heading} tabIndex={-1}>{operator ? 'Add a model link or files' : 'Request from a link'}</h2>
    <p className="quiet small-note">{quick ? 'Review the suggested layout before publishing.' : intent === 'print'
      ? 'An operator will confirm the files. You won’t need to request the print again.'
      : operator ? 'Choose files with or without a link, or save a link for later.' : 'An operator will review the link for the library. No print will be requested.'}</p>
    <form ref={form} className="import-form" onSubmit={(event) => { event.preventDefault(); if (quick) prepare(); else void check(); }}>
      <label>Source URL{operator && intent === 'save' && ' (optional with files)'}<input required={!quick} type="url" value={url} disabled={busy || preparing || !!started} onBlur={() => void suggestTitle()} onChange={(event) => {
        lookup.current?.abort(); lookup.current = null; setTitleStatus(''); setUrl(event.target.value); setSuggestion(linkTitle(event.target.value));
        setProjectId(''); setMatch(null); setAllowExisting(false);
      }} /></label>
      <label>{quick ? 'Project title' : 'Title (optional)'}<input value={started?.request.title || title || suggestion} placeholder={fromFile} aria-describedby={hint ? 'title-origin' : undefined} disabled={busy || preparing || !!started} maxLength={256} onChange={(event) => {
        lookup.current?.abort(); setTitleStatus(''); setSuggestion(''); setTitle(event.target.value);
      }} /></label>
      <fieldset disabled={busy || preparing || !!started}><legend>What would you like?</legend><div className="choice-list">
        <label><input type="radio" name="link-intent" checked={intent === 'print'} onChange={() => { setIntent('print'); setFiles([]); setMatch(null); }} />Request a print</label>
        <label><input type="radio" name="link-intent" checked={intent === 'save'} onChange={() => setIntent('save')} />{operator ? 'Add to library only' : 'Suggest a model only'}</label>
      </div>{intent === 'print' && <PrintChoices settings={settings} value={print} onChange={setPrint} />}</fieldset>
      {operator && intent === 'save' && <label>Files or ZIP archives<input type="file" multiple disabled={busy || preparing || !!started}
        onChange={e => { uploadKeys.current.clear(); setFiles(Array.from(e.target.files ?? [])); setMatch(null); }} /></label>}
      <details><summary>Notes (optional)</summary><label>Notes (optional)<textarea value={notes} disabled={busy || preparing || !!started} maxLength={2000} rows={2} onChange={(event) => setNotes(event.target.value)} /></label></details>
      <button className={`button ${match ? 'button-outline' : 'button-primary'}`} disabled={busy || preparing || (quick && (!name || !!match))}
        type="submit">{preparing ? stage : busy ? 'Please wait…' : started ? 'Retry preparation' : quick ? 'Review files' : 'Check source'}</button>
      {started && !preparing && <button type="button" className="button button-outline" onClick={() => {
        reset(); setError(''); onSubmitted(started, 'save');
      }}>Return to saved project</button>}
      {hint && <small className="quiet" id="title-origin" role="status">{hint}</small>}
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
            : !quick && <label className="import-existing"><input type="checkbox" checked={allowExisting} disabled={busy} onChange={(event) => setAllowExisting(event.target.checked)} />Submit anyway: I need different or missing files.</label>}
        </>}
        {!quick && match.pending && !(intent === 'print' && projectId) && <p className="notice notice-success">Someone has already submitted this link. Submitting will join that shared import and keep your notes. An operator’s decision affects everyone following it.</p>}
        {!match.pending && match.projects.length === 0 && <p>No matching library project or active import found.</p>}
        {quick ? <><p>This link already exists. No files were uploaded.</p>
          <button className="button button-outline" type="button" onClick={() => {
            setFiles([]);
            const picker = form.current?.querySelector<HTMLInputElement>('input[type=file]');
            if (picker) picker.value = '';
          }}>Continue with link only</button></> :
          <button className="button button-primary" type="button" disabled={busy || (match.projects.length > 0 && !allowExisting && !(intent === 'print' && projectId))} onClick={() => void submit()}>{submitLabel}</button>}
      </section>}
    </div>
  </section>;
}

type SharedDecision = Omit<Exclude<ImportDecision, { action: 'accept' }>, 'note'>;

function PrintHandoff({ item, operator }: { item: ImportRequest; operator: boolean }) {
  const chooser = useRef<HTMLAnchorElement>(null);
  const previous = useRef(item.status);
  useEffect(() => {
    if (previous.current !== 'imported' && item.status === 'imported') chooser.current?.focus();
    previous.current = item.status;
  }, [item.status]);
  const prints = item.submissions.filter(entry => entry.print);
  const pending = ['declined', 'canceled'].includes(item.status) ? 0 :
    item.pendingPrintCount ?? prints.filter(entry => !entry.withdrawnAt && !entry.printRequestId).length;
  const published = item.status === 'imported';
  return <>
    {pending > 0 && <div className="print-handoff" role="status">
      <strong>{pending} print {pending === 1 ? 'request' : 'requests'} {published ? 'awaiting file selection' : 'waiting for publication'}</strong>
      {published && operator ? <Link ref={chooser} className="button button-primary" to={`/queue#import-${item.id}`}>Choose print files</Link> :
        <span>{operator ? 'Choose print files in Queue after publication.' : published ? 'An operator will choose the files.' : 'An operator will review the model first.'}</span>}
    </div>}
    {!operator && prints.map(entry => entry.print && <p key={entry.id} className="small-note">
      {entry.withdrawnAt ? 'Withdrawn' : `${entry.print.quantity} requested · ${preferenceName(entry.print.preference, entry.print.swatch)}`} ·{' '}
      <Link to={`/requests#submission-${entry.id}`}>Track print {entry.id.slice(0, 8)}</Link>
    </p>)}
  </>;
}

function ImportCard({ item, user, onChanged }: { item: ImportRequest; user: HouseholdUser; onChanged: () => void }) {
  const operator = user.role === 'operator';
  const [detail, setDetail] = useState(item);
  const [accepted, setAccepted] = useState(false);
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

  async function decide(decision: ImportDecision) {
    if (decision.action !== 'accept' && !decision.note) {
      setError('A note is required to decline or cancel an import.');
      return;
    }
    setPending(undefined);
    setBusy(true);
    setError('');
    try {
      const result = await request<{ request: ImportRequest }>(`/api/imports/${encodeURIComponent(detail.id)}`, {
        method: 'PATCH',
        headers: { 'X-Expected-Operator': user.id },
        body: JSON.stringify(decision),
      });
      setAccepted(decision.action === 'accept');
      setDetail(result.request);
      setNote('');
      onChanged();
    } catch (reason) {
      if (reason instanceof ImportApiError && reason.status === 409) {
        setError('This import changed. Review the latest submissions before trying again.');
        try {
          const latest = await request<{ request: ImportRequest }>(`/api/imports/${encodeURIComponent(detail.id)}`);
          setDetail(latest.request);
          onChanged();
        } catch {
          setError('This import changed. Refresh imports before trying again.');
        }
      } else {
        setError(message(reason));
      }
    } finally {
      setBusy(false);
    }
  }

  const name = detail.title || detail.source.canonicalUrl || 'Local files';
  return <article className="request-card import-card" aria-label={name}>
    <header className="request-card-header">
      <h3>{name}</h3>
      <span className={`request-status status-${detail.status}`}>{labels[detail.status]}</span>
    </header>
    <PrintHandoff item={detail} operator={operator} />
    <div className="import-origin">
      <WebsiteLink url={detail.source.url} />
      <SourceMetadata source={detail.source} />
    </div>
    {detail.projectId && <p><Link to={`/projects/${encodeURIComponent(detail.projectId)}`}>View library project</Link></p>}
    <p className="quiet small-note">Submitted <time dateTime={detail.createdAt}>{new Date(detail.createdAt).toLocaleString()}</time></p>
    {detail.status === 'awaiting_files' && !operator && !detail.pendingPrintCount && <p className="small-note">An operator will add the files.</p>}
    {operator && detail.status === 'submitted' && !confirm && <button className="button button-primary" disabled={busy} type="button"
      onClick={() => void decide({ action: 'accept', expectedRevision: detail.revision, note: note.trim() || undefined })}>Accept and add files</button>}
    {operator && ['awaiting_files', 'ready_for_review', 'publishing', 'catalog_pending', 'imported'].includes(detail.status) &&
      <ImportIntake operatorId={user.id} item={detail} onChanged={onChanged} startOpen={accepted} />}
    <details className="request-history">
      <summary>{operator ? 'Household submissions and history' : 'Your submissions and import history'}</summary>
      <ul className="import-submissions">{detail.submissions.map((entry) => <li key={entry.id}>
        <strong>{entry.requester.username}</strong>{entry.title && <p>{entry.title}</p>}
        <p>{entry.withdrawnAt ? 'Print withdrawn' : entry.print ? `${entry.print.quantity} requested · ${preferenceName(entry.print.preference, entry.print.swatch)}` : 'Save to library only'}</p>
        {entry.print && operator && <Link to={`/queue#submission-${entry.id}`}>Track print {entry.id.slice(0, 8)}</Link>}
        {entry.profileId && <p>Profile {entry.profileId}</p>}
        {entry.print?.variantNote && <p>{entry.print.variantNote}</p>}
        {entry.notes && <p className="import-notes">{entry.notes}</p>}
        <WebsiteLink url={entry.sourceUrl} />
      </li>)}</ul>
      {detail.nextSubmissions && <button type="button" className="button button-outline" disabled={busy}
        onClick={() => void loadSubmissions()}>Load more submissions</button>}
      <ol>{detail.history.map((entry) => <li key={entry.id}>{labels[entry.status]} · {entry.actor.username} · <time dateTime={entry.createdAt}>{new Date(entry.createdAt).toLocaleString()}</time>{entry.note && <p className="import-notes">{entry.note}</p>}</li>)}</ol>
    </details>
    {operator && active && <details className="import-decisions" onToggle={e => {
      if (!e.currentTarget.open) setPending(undefined);
    }}>
      <summary>Decision note, decline or cancel</summary>
      <label className="operator-note">Decision note (required for decline or cancel)<textarea value={note} disabled={busy} maxLength={2000} rows={2} onChange={(event) => setNote(event.target.value)} /></label>
      <p className="quiet small-note">{detail.nextSubmissions
        ? 'Open household submissions and load all remaining submissions before declining or canceling.'
        : 'Decisions apply to this shared import and everyone following it.'}</p>
      {pending && !confirm && <p role="alert">This import changed. Review the submissions before confirming again.</p>}
      {confirm ? <div className="request-actions" role="group" aria-label="Confirm shared decision">
        <p>This will {confirm.action} the import for everyone following it, including {Array.from(new Set(detail.submissions.map(s => s.requester.username))).join(', ')}.</p>
        <button className="button button-primary" disabled={busy} onClick={() => void decide({ ...confirm, note: note.trim() })}>Confirm {confirm.action}</button>
        <button className="button button-quiet" disabled={busy} onClick={() => setPending(undefined)}>Go back</button>
      </div> : <div className="request-actions">
        <button className="button button-outline" disabled={busy || !!detail.nextSubmissions} type="button" onClick={() => review('decline')}>Decline import</button>
        <button className="button button-quiet" disabled={busy || !!detail.nextSubmissions} type="button" onClick={() => review('cancel')}>Cancel import for everyone</button>
      </div>}
    </details>}
    {error && <p className="notice notice-error" role="alert">{error}</p>}
  </article>;
}

export function ImportQueue({ user }: { user: HouseholdUser }) {
  const [page, setPage] = useState(1);
  const [data, setData] = useState<ImportPage | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState<{ message: string; submissionId?: string }>();
  const receipt = useRef<HTMLDivElement>(null);
  useEffect(() => { if (success) receipt.current?.focus(); }, [success]);
  const [refresh, setRefresh] = useState(0);
  const [prepared, setPrepared] = useState<Prepared>();
  const reviewHeading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { if (prepared) reviewHeading.current?.focus(); }, [prepared]);
  const updated = data?.items.find(item => item.id === prepared?.item.id);
  const reviewing = prepared && updated && updated.revision >= prepared.item.revision ? updated : prepared?.item;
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
      <h1 className="sr-only">Model links</h1>
      <button className="button button-outline" disabled={loading} type="button" onClick={() => setRefresh((value) => value + 1)}>Refresh imports</button>
    </div>
    {prepared && reviewing ? <section className="quick-review">
      <div className="settings-row"><h2 ref={reviewHeading} tabIndex={-1}>{reviewing.status === 'imported' ? reviewing.title : 'Review files'}</h2>
        <button className="button button-outline" onClick={() => { setPrepared(undefined); setPage(1); setRefresh(n => n + 1); }}>Back to links</button>
      </div>
      {['canceled', 'declined'].includes(reviewing.status) ? <p role="alert">This project is no longer active.</p> : <>
        <PrintHandoff item={reviewing} operator={operator} />
        <ImportIntake item={reviewing} operatorId={user.id} initial={prepared.initial} onChanged={() => setRefresh(n => n + 1)} />
      </>}
    </section> : <AddPrint user={user} onPrepared={review => { setPrepared(review); setSuccess(undefined); setPage(1); setRefresh(n => n + 1); }} onSubmitted={(result, intent) => {
      const print = intent === 'print';
      const message = print ? result.request.status === 'imported'
        ? 'Matched to the library. Check your print for the next step.'
        : operator ? 'Print requested. Publish the model before choosing print files.'
          : 'Print requested. An operator will review the model and choose the files.'
        : result.request.status === 'awaiting_files' && operator ? 'Project saved. Open the workspace below to continue.'
          : result.joined ? 'Your link and notes were saved with the existing submission.' : 'Link saved for review.';
      setSuccess({
        message, submissionId: print ? result.submissionId : undefined,
      });
      setPage(1);
      setRefresh((value) => value + 1);
    }} />}
    {success && <div className="notice notice-success" ref={receipt} tabIndex={-1} role="status"><p>{success.message}</p>
      {success.submissionId && <Link to={`${operator ? '/queue' : '/requests'}#submission-${success.submissionId}`}>Track your print</Link>}</div>}
    <section className="request-list-section" aria-labelledby="imports-list-heading" aria-busy={loading}>
      <div className="section-heading"><h2 id="imports-list-heading">{operator ? 'Household links' : 'Your links'}</h2>{data && <span className="quiet">{data.total} total</span>}</div>
      {error && <p className="notice notice-error" role="alert">{error}</p>}
      {loading && <p role="status">Loading imports…</p>}
      {!loading && !error && data?.items.length === 0 && <p className="empty-note">{operator ? 'No links or files to review.' : 'No links yet. Add a model link above to get started.'}</p>}
      {data?.page === page && <div className="request-list">{data.items.filter(item => item.id !== prepared?.item.id).map((item) => <ImportCard key={item.id} item={item} user={user} onChanged={() => setRefresh((value) => value + 1)} />)}</div>}
      {(page > 1 || (data && data.total > data.pageSize)) && <nav className="import-pagination" aria-label="Import pages">
        <button className="button button-outline" disabled={loading || page === 1} type="button" onClick={() => setPage((value) => value - 1)}>Previous imports</button>
        <span>Page {page}</span>
        <button className="button button-outline" disabled={loading || !data || page * data.pageSize >= data.total} type="button" onClick={() => setPage((value) => value + 1)}>Next imports</button>
      </nav>}
    </section>
  </main>;
}
