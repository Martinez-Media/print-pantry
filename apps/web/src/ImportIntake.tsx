import { useLayoutEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { isOsMetadata, linkedLayout } from '@print-pantry/contracts';
import type { ImportIntakeResult, ImportMetadata, ImportPlanFile, ImportRequest } from '@print-pantry/contracts';
import { useImportOperation } from './useImportOperation.js';
import { ApiError, apiRequest, errorMessage } from './api.js';

const intakeRequest = apiRequest<ImportIntakeResult>;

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

type IntakeProps = { item: ImportRequest; operatorId: string; onChanged: () => void; initial?: ImportIntakeResult };

export function ImportIntake(props: IntakeProps) {
  return <IntakeWorkspace key={`${props.operatorId}:${props.item.id}`} {...props} />;
}

function IntakeWorkspace({ item, operatorId, onChanged, initial }: IntakeProps) {
  const [open, setOpen] = useState(!!initial);
  const [result, setResult] = useState<ImportIntakeResult | null>(initial ?? null);
  const current = useRef<ImportIntakeResult | null>(initial ?? null);
  const [metadata, setMetadata] = useState<ImportMetadata>(initial?.intake.plan?.metadata ?? initialMetadata(item.title || ''));
  const [tags, setTags] = useState(metadata.tags.join(', '));
  const [files, setFiles] = useState<ImportPlanFile[]>(initial?.intake.plan?.files ?? []);
  const [pending, setPending] = useState<File[]>([]);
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
      if (!signal.aborted) setError(errorMessage(reason));
    }).finally(() => { if (!signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [open, item.revision, base]);

  async function failed(reason: unknown, signal: AbortSignal) {
    let detail = errorMessage(reason);
    if (reason instanceof ApiError && reason.status === 409) {
      detail += ' This import changed. Latest intake and request state refreshed; review before retrying.';
      try {
        const next = await intakeRequest(`${base}/intake`, { signal });
        if (!signal.aborted) apply(next);
      } catch (refreshError) { detail += ` Intake refresh failed: ${errorMessage(refreshError)}`; }
    }
    if (signal.aborted) return;
    onChanged();
    setError(detail);
  }

  function mutate(endpoint: string, payload: object = {}, method = 'POST') {
    setError('');
    void run((signal) => intakeRequest(`${base}/${endpoint}`, {
      signal, method, headers: { 'Content-Type': 'application/json', 'X-Expected-Operator': operatorId },
      body: JSON.stringify({ ...payload, expectedRevision: current.current?.revision ?? item.revision }),
    }), (next) => { apply(next); onChanged(); }, failed);
  }

  async function upload(signal: AbortSignal) {
    setError('');
    await uploadForReview(base, operatorId, current.current?.revision ?? item.revision, pending, uploadKeys.current, signal, (file, next) => {
      apply(next);
      uploadKeys.current.delete(file);
      setPending((remaining) => remaining.filter((candidate) => candidate !== file));
    });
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
  const canEdit = !busy && !locked && Boolean(result?.intake.configured && result.intake.prepared);
  const projectId = result?.projectId || item.projectId;

  return <section className="import-intake" aria-label="Manual import intake">
    <button className="button button-outline" type="button" disabled={busy} aria-expanded={open} onClick={() => setOpen((value) => !value)}>
      {open ? 'Hide import workspace' : 'Open import workspace'}
    </button>
    {open && <>
      <p className="small-note">Originals are retained for recovery. Only published files appear in the library.</p>
      {busy && <p role="status">Working on import…</p>}
      {error && <p className="notice notice-error" role="alert">{error}</p>}
      {!result && !busy && <button className="button button-outline" type="button" onClick={() => {
        setError('');
        void run((signal) => intakeRequest(`${base}/intake`, { signal }), apply, failed);
      }}>Retry loading intake</button>}
      {result && <>
        {result.intake.lastError && result.intake.lastError !== error && <p className="notice notice-error" role="alert">{result.intake.lastError}</p>}
        {!result.intake.configured && <p className="notice notice-error">Manual import storage is not configured. Set IMPORT_STORAGE_ROOT and MANAGED_LIBRARY_ROOT to separate writable roots, then restart the server. No files have been published by this action.</p>}
        {result.intake.configured && !result.intake.prepared && !locked && <button className="button button-primary" type="button" disabled={busy} onClick={() => mutate('prepare')}>Prepare import</button>}
        {result.intake.prepared && <>
          <details open={!plan || undefined}><summary>{result.intake.uploads.length} original uploads</summary>
          {!locked && <fieldset className="import-upload" disabled={!canEdit}>
            <legend>Upload original files</legend>
            <label>Files or ZIP archives<input type="file" multiple onChange={(event) => {
              setPending(Array.from(event.target.files || []));
              event.target.value = '';
            }} /></label>
            <p className="small-note quiet">You can select multiple files. ZIP extraction limits apply. Folder paths are preserved when your browser supplies them. Adding or removing files invalidates the saved plan.</p>
            {pending.length > 0 && <ul>{pending.map((file, index) => <li key={index}>{file.webkitRelativePath || file.name} ({file.size} bytes)</li>)}</ul>}
            <button className="button button-outline" type="button" disabled={!canEdit || pending.length === 0} onClick={() => void run(upload, onChanged, failed)}>Upload selected files</button>
            {pending.length > 0 && <button className="button button-quiet" type="button" onClick={() => setPending([])}>Clear selected files</button>}
          </fieldset>}
          <ul className="import-upload-list">{result.intake.uploads.map((entry) => <li key={entry.id}>
            <span>{entry.name} · {entry.fileCount} files · {entry.size} bytes</span>
            <a className="button button-outline button-small" href={`${base}/files/${encodeURIComponent(entry.id)}/original`} download aria-label={`Download original ${entry.name}`}>Download original</a>
            {!locked && <button className="button button-quiet button-small" type="button" disabled={!canEdit} onClick={() => mutate(`files/${encodeURIComponent(entry.id)}`, {}, 'DELETE')}>Remove {entry.name}</button>}
          </li>)}</ul></details>
          {!locked && <form className="import-form" onSubmit={(event) => {
            event.preventDefault();
            mutate('plan', {
              metadata: { ...metadata, name: metadata.name.trim(), tags: tags.split(',').map((tag) => tag.trim()).filter(Boolean) },
              ...(plan ? { files: files.map(({ id, path, include }) => ({ id, path, include })) } : {}),
            });
          }}>
            <fieldset disabled={!canEdit}>
              <legend>Project details</legend>
              <label>Project title<input required maxLength={256} value={metadata.name} onChange={(event) => field('name', event.target.value)} /></label>
              <details><summary>Category, tags and credits</summary>
              <label>Category (optional)<input maxLength={256} value={metadata.category || ''} placeholder="Home/Desk" onChange={(event) => field('category', event.target.value)} /></label>
              <label>Tags (comma-separated)<input value={tags} onChange={(event) => { setTags(event.target.value); edited(); }} /></label>
              <label>Designer (optional)<input maxLength={256} value={metadata.designer || ''} onChange={(event) => field('designer', event.target.value)} /></label>
              <label>License (optional)<input maxLength={256} value={metadata.license || ''} onChange={(event) => field('license', event.target.value)} /></label>
              <label>Description (optional)<textarea maxLength={2000} value={metadata.description || ''} onChange={(event) => field('description', event.target.value)} /></label>
              <label>Project notes (optional)<textarea maxLength={2000} value={metadata.notes || ''} onChange={(event) => field('notes', event.target.value)} /></label>
              </details>
            </fieldset>
            {plan && <details open={plan.warnings.some(w => w.startsWith('Resolve destination conflicts')) || undefined}>
              <summary>Review file layout · {files.filter(f => f.include).length} of {files.length} included</summary>
              <fieldset disabled={!canEdit}><legend>Files and folders</legend>
                <ImportFileSections files={files} onFileChange={updateFile} />
              </fieldset>
            </details>}
            {dirty && plan && <p role="status">Unsaved changes. Save plan before publishing.</p>}
            {pending.length > 0 && <p className="small-note">Upload or clear selected files before processing or publishing.</p>}
            {(!plan || dirty || error) && <button className="button button-primary" type="submit" disabled={!canEdit || !result.intake.uploads.length || pending.length > 0 || !metadata.name.trim()}>{plan ? 'Save plan' : 'Process files'}</button>}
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
          {!locked && <button className="button button-primary" type="button" disabled={!canEdit || dirty || pending.length > 0 || (plan.duplicates.length > 0 && !confirmed)} onClick={() => mutate('publish', { confirmDuplicates: confirmed })}>Publish to managed library</button>}
        </>}
        {recovering && <>
          <label className="import-existing"><input type="checkbox" checked={confirmed} disabled={busy} onChange={(event) => setConfirmed(event.target.checked)} />I confirm creating a separate project if publication finds duplicates, including matches discovered since this plan was saved.</label>
          <button className="button button-primary" type="button" disabled={busy || !result.intake.configured} onClick={() => mutate('publish', { confirmDuplicates: confirmed })}>{item.status === 'catalog_pending' ? 'Finish catalog registration' : 'Retry publication'}</button>
        </>}
        {result.intake.publishedPath && <p className="small-note import-source">Published path: {result.intake.publishedPath}</p>}
        {projectId && (initial || !item.projectId) && <p><Link to={`/projects/${encodeURIComponent(projectId)}`}>View library project</Link></p>}
      </>}
    </>}
  </section>;
}
