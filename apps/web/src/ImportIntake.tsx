import { useLayoutEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { isOsMetadata, linkedLayout } from '@print-pantry/contracts';
import type { ImportIntakeResult, ImportMetadata, ImportPlanFile, ImportRequest } from '@print-pantry/contracts';
import { useImportOperation } from './useImportOperation.js';
import { ApiError, apiRequest, errorMessage } from './api.js';

const intakeRequest = apiRequest<ImportIntakeResult>;

export function fileTitle(file?: File) {
  return file?.name.replace(/\.[^.]+$/, '').replace(/_+/g, ' ').trim().slice(0, 256) || '';
}

export function intakeMessage(reason: unknown) {
  const message = errorMessage(reason);
  if (/IMPORT_STORAGE_ROOT|MANAGED_LIBRARY_ROOT/.test(message)) return 'Ask the host to set up upload and library folders, then retry.';
  if (reason instanceof ApiError && message.includes('non-JSON response')) return reason.status === 413
    ? 'The upload is too large (HTTP 413). Try a smaller file.'
    : `The server could not complete this step (HTTP ${reason.status}). Try again or contact the host.`;
  return message;
}

export async function uploadForReview(base: string, operatorId: string, revision: number, pending: File[],
  keys: Map<File, string>, signal: AbortSignal, saved: (file: File, next: ImportIntakeResult) => void) {
  for (const file of pending) {
    signal.throwIfAborted();
    const name = file.webkitRelativePath || file.name;
    const key = keys.get(file) ?? crypto.randomUUID();
    keys.set(file, key);
    const query = new URLSearchParams({ name, uploadKey: key, expectedRevision: String(revision) });
    const next = await intakeRequest(`${base}/files?${query}`, {
      signal, method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-Expected-Operator': operatorId }, body: file,
    });
    signal.throwIfAborted();
    // A refresh after a lost response may already include this exact upload.
    const replay = next.revision === revision && next.intake.uploads.some(upload => upload.id === key);
    if (!replay && next.revision !== revision + 1) throw new ApiError('The files changed. Review the saved uploads before continuing.', 409);
    saved(file, next);
    revision = next.revision;
  }
  return revision;
}

export function initialMetadata(name: string): ImportMetadata {
  return { name, category: null, description: null, designer: null, license: null, notes: null, tags: [] };
}

export async function prepareForReview(
  base: string, operatorId: string, revision: number, prepared: boolean, metadata: ImportMetadata,
  pending: File[], keys: Map<File, string>, signal: AbortSignal, stage: (value: string) => void,
  saved: (next: ImportIntakeResult, file?: File) => void,
) {
  const headers = { 'X-Expected-Operator': operatorId };
  if (!prepared) {
    stage('Preparing files…');
    const next = await intakeRequest(`${base}/prepare`, {
      method: 'POST', headers, signal, body: JSON.stringify({ expectedRevision: revision }),
    });
    signal.throwIfAborted();
    if (next.intake.plan || next.intake.uploads.length) throw new ApiError('Review the files already saved here first.', 409);
    saved(next);
    revision = next.revision;
  }
  stage('Uploading files…');
  const expectedRevision = await uploadForReview(base, operatorId, revision, pending, keys, signal, (file, next) => {
    if (next.intake.plan) throw new ApiError('Review the saved layout first.', 409);
    saved(next, file);
  });
  signal.throwIfAborted();
  stage('Organizing files…');
  return intakeRequest(`${base}/plan`, {
    method: 'POST', headers, signal, body: JSON.stringify({ expectedRevision, metadata }),
  });
}

function ImportFileSections({ files, onFileChange }: {
  files: ImportPlanFile[];
  onFileChange?: (id: string, change: { include: boolean } | { path: string }) => void;
}) {
  const linked = linkedLayout(files.map((file) => file.originalPath)).folder;
  return <div className="import-plan-groups">
    {linked && onFileChange && <p className="small-note">Linked files must stay together. To change their names or layout, correct the source and upload it again.</p>}
    {[true, false].map((include) => {
      const group = files.filter((file) => file.include === include);
      const label = include ? 'Included' : 'Excluded';
      return <section className="import-file-section" aria-label={`${label} files`} key={label}>
        <h5>{label} ({group.length})</h5>
        {!include && group.length > 0 && <p className="small-note quiet">Retained in original uploads; not published to the library.</p>}
        {group.length === 0 ? <p className="small-note quiet">No {label.toLowerCase()} files.</p> :
          <ul className="import-plan-files">{group.map((file) => <li className="import-plan-file" key={file.id}>
            {onFileChange && (!linked || isOsMetadata(file.originalPath)) ? <>
              <label className="import-include"><input type="checkbox" checked={file.include} onChange={(event) => onFileChange(file.id, { include: event.target.checked })} />Include {file.originalPath}</label>
              <span className="small-note quiet">{file.kind} · {file.size} bytes</span>
              {include && <label>Proposed path for {file.originalPath}<input required value={file.path} onChange={(event) => onFileChange(file.id, { path: event.target.value })} /></label>}
            </> : <>
              <span className="import-source">{file.originalPath}</span>
              {include && <span className="small-note quiet import-source">→ {file.path}</span>}
            </>}
          </li>)}</ul>}
      </section>;
    })}
  </div>;
}

type IntakeProps = { item: ImportRequest; operatorId: string; onChanged: () => void; initial?: ImportIntakeResult; startOpen?: boolean };

export function ImportIntake(props: IntakeProps) {
  return <IntakeWorkspace key={`${props.operatorId}:${props.item.id}`} {...props} />;
}

function IntakeWorkspace({ item, operatorId, onChanged, initial, startOpen }: IntakeProps) {
  const [open, setOpen] = useState(!!initial || !!startOpen);
  const picker = useRef<HTMLInputElement>(null);
  const focusFiles = useRef(startOpen);
  const layout = useRef<HTMLElement>(null);
  const focusLayout = useRef(false);
  const [result, setResult] = useState<ImportIntakeResult | null>(initial ?? null);
  const current = useRef<ImportIntakeResult | null>(initial ?? null);
  const [metadata, setMetadata] = useState<ImportMetadata>(initial?.intake.plan?.metadata ?? initialMetadata(item.title || ''));
  const [tags, setTags] = useState(metadata.tags.join(', '));
  const [files, setFiles] = useState<ImportPlanFile[]>(initial?.intake.plan?.files ?? []);
  const [pending, setPending] = useState<File[]>([]);
  const [stage, setStage] = useState('');
  const [suggested, setSuggested] = useState(false);
  const uploadKeys = useRef(new Map<File, string>());
  const [dirty, setDirty] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [loading, setLoading] = useState(false);
  const { busy: submitting, run } = useImportOperation(item.revision);
  const busy = loading || submitting;
  const [error, setError] = useState('');
  const base = `/api/imports/${encodeURIComponent(item.id)}`;
  const locked = ['publishing', 'catalog_pending', 'imported'].includes(item.status) || Boolean(result?.intake.publishedPath);
  const recovering = ['publishing', 'catalog_pending'].includes(item.status);

  function apply(next: ImportIntakeResult) {
    current.current = next;
    setResult(next);
    setFiles(next.intake.plan?.files || []);
    if (next.intake.plan) {
      setMetadata(next.intake.plan.metadata);
      setTags(next.intake.plan.metadata.tags.join(', '));
      setSuggested(false);
    }
    setDirty(false);
    setConfirmed(false);
  }

  useLayoutEffect(() => {
    if (!open || current.current?.revision === item.revision) {
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    setLoading(true);
    intakeRequest(`${base}/intake`, { signal }).then((next) => {
      if (!signal.aborted) apply(next);
    }).catch((reason: unknown) => {
      if (!signal.aborted) setError(intakeMessage(reason));
    }).finally(() => { if (!signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [open, item.revision, base]);

  useLayoutEffect(() => {
    if (!busy && focusFiles.current && picker.current) {
      picker.current.focus();
      focusFiles.current = false;
    }
    if (!busy && focusLayout.current && layout.current) {
      layout.current.focus();
      focusLayout.current = false;
    }
  }, [busy, result]);

  async function failed(reason: unknown, signal: AbortSignal) {
    let detail = intakeMessage(reason);
    if (reason instanceof ApiError && reason.status === 409) {
      try {
        const next = await intakeRequest(`${base}/intake`, { signal });
        if (!signal.aborted && next.revision !== current.current?.revision) {
          apply(next);
          detail += ' Review the latest files before retrying.';
        }
      } catch { detail += ' Refresh imports before retrying.'; }
    }
    if (signal.aborted) return;
    setStage('');
    if (!(reason instanceof ApiError && reason.status === 401)) onChanged();
    setError(detail);
  }

  function mutate(endpoint: string, payload: object = {}, method = 'POST') {
    setError('');
    void run((signal) => intakeRequest(`${base}/${endpoint}`, {
      signal, method, headers: { 'Content-Type': 'application/json', 'X-Expected-Operator': operatorId },
      body: JSON.stringify({ ...payload, expectedRevision: current.current?.revision ?? item.revision }),
    }), (next) => {
      if (endpoint === 'plan') focusLayout.current = true;
      if (endpoint === 'publish' && next.projectId) setOpen(false);
      apply(next);
      onChanged();
    }, failed);
  }

  function saved(next: ImportIntakeResult, file?: File) {
    apply(next);
    if (file) {
      uploadKeys.current.delete(file);
      setPending((remaining) => remaining.filter((candidate) => candidate !== file));
    }
  }

  async function upload(signal: AbortSignal) {
    setError('');
    await uploadForReview(base, operatorId, current.current?.revision ?? item.revision, pending, uploadKeys.current, signal,
      (file, next) => saved(next, file));
  }

  function edited() { setDirty(true); setConfirmed(false); }
  function updateFile(id: string, change: { include: boolean } | { path: string }) {
    setFiles((previous) => previous.map((file) => file.id === id ? { ...file, ...change } : file));
    edited();
  }
  function field(key: keyof Omit<ImportMetadata, 'tags'>, value: string) {
    setMetadata((previous) => ({ ...previous, [key]: key === 'name' ? value : value || null }));
    edited();
  }
  const plan = result?.intake.plan;
  const included = files.filter(file => file.include).length;
  const conflicts = plan?.warnings.some(w => w.startsWith('Resolve destination conflicts'));
  const canEdit = !busy && !locked && !!result?.intake.configured;
  const canReview = canEdit && !plan && pending.length > 0;
  const changeUploads = canEdit && !(plan && dirty);
  const projectId = result?.projectId || item.projectId;
  const lastError = result?.intake.lastError;

  function review() {
    const details = { ...metadata, name: metadata.name.trim(), tags: tags.split(',').map(tag => tag.trim()).filter(Boolean) };
    if (canReview && result) {
      setError('');
      void run(signal => prepareForReview(base, operatorId, result.revision, result.intake.prepared,
        details, pending, uploadKeys.current, signal, setStage, saved),
      next => { setStage(''); focusLayout.current = true; apply(next); onChanged(); }, failed);
    } else if (!pending.length && result?.intake.uploads.length) {
      mutate('plan', {
        metadata: details,
        ...(plan ? { files: files.map(({ id, path, include }) => ({ id, path, include })) } : {}),
      });
    }
  }

  return <section className="import-intake" aria-label="Import workspace" aria-busy={busy}>
    <button className="button button-outline" type="button" disabled={busy} aria-expanded={open} onClick={() => setOpen((value) => !value)}>
      {open ? 'Hide import workspace' : 'Open import workspace'}
    </button>
    {open && <>
      {busy && <p role="status">{stage || 'Working on import…'}</p>}
      {error && <p className="notice notice-error" role="alert">{error}</p>}
      {!result && !busy && <button className="button button-outline" type="button" onClick={() => {
        setError('');
        void run((signal) => intakeRequest(`${base}/intake`, { signal }), apply, failed);
      }}>Retry loading intake</button>}
      {result && <>
        {lastError && !error && result.intake.configured && <p className="notice notice-error" role="alert">{intakeMessage(new Error(lastError))}</p>}
        {!result.intake.configured && <p className="notice notice-error">File storage is not set up. Ask the host to configure upload and library folders.</p>}
        {(result.intake.configured || result.intake.prepared) && <>
          <details open={!plan || undefined}><summary>{plan ? `Original uploads (${result.intake.uploads.length})` : 'Add files'}</summary>
          <p className="small-note">Originals are retained for recovery. Only published files appear in the library.</p>
          {!locked && <fieldset className="import-upload" disabled={!changeUploads}>
            <legend>Upload original files</legend>
            <label>Files or ZIP archives<input ref={picker} type="file" multiple onChange={(event) => {
              const selection = Array.from(event.target.files || []);
              uploadKeys.current.clear();
              setPending(selection);
              if (!plan && (!metadata.name || suggested)) {
                setMetadata({ ...metadata, name: fileTitle(selection[0]) });
                setSuggested(true);
              }
              event.target.value = '';
            }} /></label>
            {plan && <p className="small-note quiet">Adding or removing files resets the saved layout. Save edits first.</p>}
            {pending.length > 0 && <ul>{pending.map((file, index) => <li key={index}>{file.webkitRelativePath || file.name} ({file.size} bytes)</li>)}</ul>}
            {plan && <button className="button button-outline" type="button" disabled={!pending.length} onClick={() => void run(upload, onChanged, failed)}>Upload selected files</button>}
          </fieldset>}
          {pending.length > 0 && !locked && <button className="button button-quiet" type="button" disabled={busy} onClick={() => setPending([])}>Clear selected files</button>}
          <ul className="import-upload-list">{result.intake.uploads.map((entry) => <li key={entry.id}>
            <span>{entry.name} · {entry.fileCount} files · {entry.size} bytes</span>
            <a className="button button-outline button-small" href={`${base}/files/${encodeURIComponent(entry.id)}/original`} download aria-label={`Download original ${entry.name}`}>Download original</a>
            {!locked && <button className="button button-quiet button-small" type="button" disabled={!changeUploads} onClick={() => mutate(`files/${encodeURIComponent(entry.id)}`, {}, 'DELETE')}>Remove {entry.name}</button>}
          </li>)}</ul></details>
          {!locked && <form className="import-form" onSubmit={(event) => {
            event.preventDefault();
            review();
          }}>
            <fieldset disabled={!canEdit}>
              <legend>Project details</legend>
              <label>Project title<input required maxLength={256} value={metadata.name} onChange={(event) => {
                setSuggested(false);
                field('name', event.target.value);
              }} /></label>
              {suggested && metadata.name && <small className="quiet">Suggested from the filename</small>}
              <details><summary>Category, tags and credits</summary>
              <label>Category (optional)<input maxLength={256} value={metadata.category || ''} placeholder="Home/Desk" onChange={(event) => field('category', event.target.value)} /></label>
              <label>Tags (comma-separated)<input value={tags} onChange={(event) => { setTags(event.target.value); edited(); }} /></label>
              <label>Designer (optional)<input maxLength={256} value={metadata.designer || ''} onChange={(event) => field('designer', event.target.value)} /></label>
              <label>License (optional)<input maxLength={256} value={metadata.license || ''} onChange={(event) => field('license', event.target.value)} /></label>
              <label>Description (optional)<textarea maxLength={2000} value={metadata.description || ''} onChange={(event) => field('description', event.target.value)} /></label>
              <label>Project notes (optional)<textarea maxLength={2000} value={metadata.notes || ''} onChange={(event) => field('notes', event.target.value)} /></label>
              </details>
            </fieldset>
            {plan && <details open={conflicts || undefined}>
              <summary ref={layout}>Review file layout · {included} included · {files.length - included} excluded · {plan.warnings.length} {plan.warnings.length === 1 ? 'warning' : 'warnings'}</summary>
              <fieldset disabled={!canEdit}><legend>Files and folders</legend>
                <ImportFileSections files={files} onFileChange={updateFile} />
              </fieldset>
            </details>}
            {dirty && plan && <p role="status">Unsaved changes. Save plan before publishing.</p>}
            {plan && pending.length > 0 && <p className="small-note">Upload or clear selected files before publishing.</p>}
            {(!plan || dirty || error) && <button className="button button-primary" type="submit" disabled={!canEdit || (!canReview && (!result.intake.uploads.length || !!pending.length)) || !metadata.name.trim()}>{plan ? 'Save plan' : 'Review files'}</button>}
            {!plan && result.intake.configured && <details><summary>Manual preparation</summary>
              {!result.intake.prepared ? <button className="button button-outline" type="button" disabled={busy} onClick={() => mutate('prepare')}>Prepare import</button> :
                <button className="button button-outline" type="button" disabled={busy || !pending.length} onClick={() => void run(upload, onChanged, failed)}>Upload selected files</button>}
            </details>}
          </form>}
        </>}
        {plan && <>
          {locked && <section aria-label="Published plan">
            <h4>{plan.metadata.name}</h4>
            {plan.metadata.category && <p>Category: {plan.metadata.category}</p>}
            <ImportFileSections files={plan.files} />
          </section>}
          {plan.warnings.length > 0 && <div className="notice"><strong>Plan warnings</strong><ul>{plan.warnings.map((warning, index) => <li key={index}>{warning}</li>)}</ul></div>}
          {plan.duplicates.length > 0 && <div className="notice">
            <strong>Possible library duplicates</strong>
            <ul>{plan.duplicates.map((duplicate) => <li key={duplicate.projectId}>{duplicate.storageKind === 'managed' ?
              <Link to={`/projects/${encodeURIComponent(duplicate.projectId)}`}>{duplicate.name}</Link> : duplicate.name}
              {duplicate.storageKind === 'legacy' && ' · legacy, migration required'} · {duplicate.matchingFiles} matching files</li>)}</ul>
            {!locked && <label className="import-existing"><input type="checkbox" checked={confirmed} disabled={busy || dirty} onChange={(event) => setConfirmed(event.target.checked)} />I reviewed the duplicates and confirm publishing another project.</label>}
          </div>}
          {!locked && <button className="button button-primary" type="button" disabled={!canEdit || dirty || conflicts || pending.length > 0 || (plan.duplicates.length > 0 && !confirmed)} onClick={() => mutate('publish', { confirmDuplicates: confirmed })}>Publish to library</button>}
        </>}
        {recovering && !projectId && <>
          <label className="import-existing"><input type="checkbox" checked={confirmed} disabled={busy} onChange={(event) => setConfirmed(event.target.checked)} />I confirm creating a separate project if publication finds duplicates, including matches discovered since this plan was saved.</label>
          <button className="button button-primary" type="button" disabled={busy || !result.intake.configured} onClick={() => mutate('publish', { confirmDuplicates: confirmed })}>{item.status === 'catalog_pending' ? 'Finish catalog registration' : 'Retry publication'}</button>
        </>}
        {result.intake.publishedPath && <details><summary>Storage details</summary>
          <p className="small-note import-source">{projectId ? 'Library folder' : 'Reserved folder'}: {result.intake.publishedPath}</p>
        </details>}
      </>}
    </>}
    {projectId && (initial || !item.projectId) && <p role="status">Published. <Link to={`/projects/${encodeURIComponent(projectId)}`}>View library project</Link></p>}
  </section>;
}
