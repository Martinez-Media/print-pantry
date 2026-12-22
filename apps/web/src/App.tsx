import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { BrowserRouter, Link, matchPath, useLocation, useNavigate } from 'react-router-dom';
import type { MeshGeometry, Point3D, Triangle } from './MeshViewer.js';
import { ImportQueue } from './ImportQueue.js';
import { SourceDiscovery } from './SourceDiscovery.js';
import { LibraryManagement } from './LibraryManagement.js';
import { LibraryImport } from './LibraryImport.js';
import { AiSettings } from './AiSettings.js';
import type { CatalogFile as ProjectFile, CatalogPage as CatalogResponse, CatalogProjectDetail, CatalogProjectSummary, HouseholdUser, PendingFulfillment, Printer, PrintOption, PrintRequestAction, PrintRequestDetail, PrintRequestEvent, PrintRequestPage, PrintRequestQueue, PrintRequestStatus, PrintRequestSummary, PrintSettings, SubmitFulfillment, SubmitPrintRequest } from '@print-pantry/contracts';
import { ApiError, apiRequest, errorMessage, useResource } from './api.js';
import { defaultIntent, preferenceName, PrintChoices } from './PrintChoices.js';
import { FulfillmentReview, OptionEditor, FarmSettings, OwnedImports } from './PrintOperations.js';

type User = HouseholdUser & { canAccessSourceFiles?: boolean };
type PrintRequest = PrintRequestSummary;
type RequestResponse = { request: PrintRequestDetail };
type QueueResponse = PrintRequestQueue;
type Project = CatalogProjectDetail;
type ProjectResponse = { project: Project };

const pageSize = 12;
const naturalCompare = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const InteractiveMesh = lazy(() => import('./MeshViewer.js'));
const requestableFileTypes = new Set(['mesh', 'source', 'print']);

function safeSameOriginUrl(value?: string | null): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value, window.location.origin);
    return url.origin === window.location.origin ? `${url.pathname}${url.search}${url.hash}` : undefined;
  } catch {
    return undefined;
  }
}

function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return 'Size unavailable';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let size = bytes / 1024;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  return `${new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(size)} ${units[unit]}`;
}

function formatDate(value?: string | null): string | undefined {
  if (!value) return undefined;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return undefined;
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(date);
}

function requestStatusLabel(status: PrintRequestStatus): string {
  const labels: Record<string, string> = {
    requested: 'Requested',
    queued: 'Queued',
    printing: 'Printing',
    failed: 'Failed',
    completed: 'Completed',
    declined: 'Declined',
    canceled: 'Canceled',
  };
  return labels[status] || status;
}

function requestHistoryLabel(entry: PrintRequestEvent): string {
  if (entry.action === 'reorder') {
    return entry.fromPosition != null && entry.toPosition != null
      ? `Moved in queue from ${entry.fromPosition} to ${entry.toPosition}`
      : 'Queue order changed';
  }
  if (entry.action === 'select_next') return 'Next print selection changed';
  if (entry.action === 'assign') return 'Printer assignment changed';
  return entry.toStatus ? requestStatusLabel(entry.toStatus) : entry.action;
}

function unavailableSourceMessage(reason?: string | null): string {
  const messages: Record<string, string> = {
    project_missing: 'The project source is no longer available.',
    asset_missing: 'The selected source file is no longer available.',
    version_missing: 'The selected file version is no longer available.',
    version_not_current: 'The selected file version is no longer current or available.',
    migration_required: 'This project is not active in the managed library. Ask an operator to migrate and activate it.',
    not_printable: 'This older request contains a file that cannot be printed. Close the request and select a printable file.',
    library_offline: 'Library storage is offline; the source cannot be checked right now.',
  };
  return messages[reason ?? ''] ?? 'One or more requested source files are no longer available.';
}

function isPoint3D(value: unknown): value is Point3D {
  return Array.isArray(value)
    && value.length === 3
    && value.every((coordinate) => typeof coordinate === 'number' && Number.isFinite(coordinate));
}

function parseMeshGeometry(value: unknown): MeshGeometry {
  if (!value || typeof value !== 'object') throw new Error('The preview response was invalid.');
  const response = value as { triangles?: unknown; sampled?: unknown };
  if (!Array.isArray(response.triangles) || response.triangles.length === 0 || response.triangles.length > 75_000) {
    throw new Error('No supported mesh geometry was returned.');
  }
  const triangles: Triangle[] = [];
  for (const triangle of response.triangles) {
    if (!Array.isArray(triangle) || triangle.length !== 3 || !triangle.every(isPoint3D)) {
      throw new Error('The preview contained invalid mesh geometry.');
    }
    triangles.push([triangle[0], triangle[1], triangle[2]]);
  }
  return { triangles, sampled: response.sampled === true };
}

function MeshPreview({ file }: { file: ProjectFile }) {
  const geometryUrl = safeSameOriginUrl(file.geometryUrl);
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [geometry, setGeometry] = useState<MeshGeometry | null>(null);
  const [error, setError] = useState('');

  async function loadGeometry() {
    if (!geometryUrl) return;
    setLoading(true);
    setError('');
    try {
      const separator = geometryUrl.includes('?') ? '&' : '?';
      const response = await apiRequest<unknown>(`${geometryUrl}${separator}quality=interactive-v3`);
      setGeometry(parseMeshGeometry(response));
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setLoading(false);
    }
  }

  function togglePreview() {
    if (open) {
      setOpen(false);
      return;
    }
    setOpen(true);
    if (!geometry) void loadGeometry();
  }

  if (file.fileType.toLowerCase() !== 'mesh' || !['.stl', '.3mf'].includes(file.extension.toLowerCase())) return null;
  if (!geometryUrl) {
    return <span className="mesh-unavailable" role="status">3D preview unavailable</span>;
  }

  return (
    <div className={`mesh-preview-control ${open ? 'mesh-preview-open' : ''}`}>
      <button
        aria-label={`${open ? 'Hide' : 'Explore'} 3D preview for ${file.name}`}
        className="button button-small button-outline"
        disabled={loading}
        onClick={togglePreview}
        type="button"
      >
        {loading ? 'Loading 3D…' : open ? 'Hide 3D' : 'Explore 3D'}
      </button>
      {open && loading && <p className="mesh-state" role="status">Loading 3D preview…</p>}
      {open && error && (
        <div className="mesh-error">
          <p role="alert">3D preview could not be loaded: {error}</p>
          <button className="button button-small button-quiet" onClick={() => void loadGeometry()} type="button">Retry preview</button>
        </div>
      )}
      {open && geometry && (
        <Suspense fallback={<p className="mesh-state" role="status">Starting 3D viewer…</p>}>
          <InteractiveMesh fileName={file.name} geometry={geometry} />
        </Suspense>
      )}
    </div>
  );
}

function LoginForm({
  onLogin,
  busy,
  error,
}: {
  onLogin: (username: string, password: string) => Promise<void>;
  busy: boolean;
  error: string;
}) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');

  function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void onLogin(username.trim(), password);
  }

  return (
    <main className="login-shell">
      <a className="brand" href="/" aria-label="Print Pantry home">
        <span className="brand-mark" aria-hidden="true">P</span>
        <span>Print Pantry</span>
      </a>
      <section className="login-card" aria-labelledby="login-heading">
        <span className="eyebrow">A little room for big ideas</span>
        <h1 id="login-heading">Welcome to the pantry</h1>
        <p>Sign in to browse your household’s print projects.</p>
        {error && <p className="notice notice-error" role="alert">{error}</p>}
        <form className="login-form" onSubmit={submit}>
          <label>
            Username
            <input
              autoComplete="username"
              name="username"
              required
              value={username}
              onChange={(event) => setUsername(event.target.value)}
            />
          </label>
          <label>
            Password
            <input
              autoComplete="current-password"
              name="password"
              required
              type="password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
            />
          </label>
          <button className="button button-primary button-wide" disabled={busy} type="submit">
            {busy ? 'Signing in…' : 'Sign in'}
          </button>
        </form>
        <p className="quiet login-note">Ask your household operator for an account if you need one.</p>
      </section>
      <footer className="login-footer">Made for keeping good projects close.</footer>
    </main>
  );
}

function ProjectPreview({ url, alt }: { url: string | null; alt: string }) {
  const src = safeSameOriginUrl(url);
  const [failed, setFailed] = useState<string>();
  return src && src !== failed ? <img alt={alt} loading="lazy" decoding="async" src={src} onError={() => setFailed(src)} />
    : <span className="image-placeholder"><span aria-hidden="true">✳</span><small>No preview available</small></span>;
}

function ProjectCard({ project, onOpen, onTag }: { project: CatalogProjectSummary; onOpen: () => void; onTag: (tag: string) => void }) {
  return (
    <article className="project-card">
      <button className="project-card-button" onClick={onOpen} type="button" aria-label={`Open ${project.name}`}>
        <span className="project-image">
          <ProjectPreview url={project.previewUrl} alt="" />
          {!project.available && <span className="image-unavailable">Files unavailable</span>}
        </span>
        <span className="project-card-copy">
          <span className="project-category">{[project.category, project.subcategory].filter(Boolean).join(' / ') || 'Uncategorized'}</span>
          <span className="project-name">{project.name}</span>
          <span className="project-description">{project.description || 'A project from your household library.'}</span>
          <span className="project-card-foot">
            <span>{project.assetCount} {project.assetCount === 1 ? 'file' : 'files'}</span>
          </span>
        </span>
      </button>
      {!!project.tags?.length && <div className="card-tags">{project.tags.map(tag =>
        <button className="tag" aria-label={`Search for tag ${tag}`} key={tag} onClick={() => onTag(tag)}>{tag}</button>)}</div>}
    </article>
  );
}

function LocalPathControl({ path, label }: { path?: string | null; label: string }) {
  const [message, setMessage] = useState('');
  const [showFallback, setShowFallback] = useState(false);
  const [copying, setCopying] = useState(false);

  async function copyPath() {
    if (!path) return;
    setCopying(true);
    setMessage('');
    setShowFallback(false);
    try {
      if (!navigator.clipboard?.writeText) throw new Error('Clipboard access is unavailable.');
      await navigator.clipboard.writeText(path);
      setMessage(`${label} path copied.`);
    } catch {
      setMessage('Clipboard access was blocked. Select the path below and copy it manually.');
      setShowFallback(true);
    } finally {
      setCopying(false);
    }
  }

  return (
    <div className="path-control">
      <button className="button button-quiet" disabled={!path || copying} onClick={() => void copyPath()} type="button">
        {copying ? 'Copying…' : `Copy ${label} path`}
      </button>
      {message && <span className="path-feedback" role="status">{message}</span>}
      {showFallback && path && (
        <label className="fallback-path">
          Local path — select and copy
          <input aria-label="Local path to copy manually" onFocus={(event) => event.currentTarget.select()} readOnly value={path} />
        </label>
      )}
    </div>
  );
}

function MetadataEditor({
  project,
  onSave,
  busy,
  onCancel,
}: {
  project: Project;
  onSave: (metadata: Pick<Project, 'description' | 'tags' | 'designer' | 'sourceUrl' | 'license' | 'notes' | 'englishTitle'>) => Promise<void>;
  busy: boolean;
  onCancel: () => void;
}) {
  const [designer, setDesigner] = useState(project.designer || '');
  const [englishTitle, setEnglishTitle] = useState(project.englishTitle ?? '');
  const [sourceUrl, setSourceUrl] = useState(project.sourceUrl || '');
  const [license, setLicense] = useState(project.license || '');
  const [notes, setNotes] = useState(project.notes || '');
  const [description, setDescription] = useState(project.description || '');
  const [tags, setTags] = useState((project.tags || []).join(', '));

  function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void onSave({
      description,
      tags: tags.split(',').map((tag) => tag.trim()).filter(Boolean),
      designer,
      englishTitle: englishTitle.trim() || null,
      sourceUrl,
      license,
      notes,
    });
  }

  return (
    <form className="metadata-form" onSubmit={submit}>
      <h3>Edit project metadata</h3>
      <label>English display title<input maxLength={256} placeholder={project.originalName} value={englishTitle} onChange={(event) => setEnglishTitle(event.target.value)} /></label>
      <label>Description<textarea rows={3} value={description} onChange={(event) => setDescription(event.target.value)} /></label>
      <label>Tags <span className="quiet">(comma separated)</span><input value={tags} onChange={(event) => setTags(event.target.value)} /></label>
      <label>Designer<input value={designer} onChange={(event) => setDesigner(event.target.value)} /></label>
      <label>Source URL<input inputMode="url" type="url" value={sourceUrl} onChange={(event) => setSourceUrl(event.target.value)} /></label>
      <label>License<input value={license} onChange={(event) => setLicense(event.target.value)} /></label>
      <label>Notes<textarea rows={3} value={notes} onChange={(event) => setNotes(event.target.value)} /></label>
      <div className="form-actions">
        <button className="button button-primary" disabled={busy} type="submit">{busy ? 'Saving…' : 'Save metadata'}</button>
        <button className="button button-quiet" onClick={onCancel} type="button">Cancel</button>
      </div>
    </form>
  );
}

function RequestForm({ project, sourceAccess, operator }: { project: Project; sourceAccess: boolean; operator: boolean }) {
  const printFiles = project.files
    .filter((file) => requestableFileTypes.has(file.fileType.toLowerCase()))
    .sort((left, right) => naturalCompare.compare(left.relativePath || left.name, right.relativePath || right.name));
  const selectableFiles = printFiles.filter((file) => file.available && file.versionId);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const options = useResource<{items: PrintOption[]}>(`/api/projects/${encodeURIComponent(project.id)}/print-options`);
  const [choice, setChoice] = useState<string | null>(null);
  const mode = choice ?? options.data?.items.find(o => o.isDefault && o.available)?.id ?? 'operator';
  const [intent, setIntent] = useState(defaultIntent);
  const key = useRef<{body: string; key: string} | null>(null);
  const [notes, setNotes] = useState('');
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);

  function toggleFile(fileId: string) {
    setSelectedIds((current) => {
      const next = new Set(current);
      if (next.has(fileId)) next.delete(fileId);
      else next.add(fileId);
      return next;
    });
  }

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (mode === 'files' && selectedIds.size === 0) {
      setError('Select at least one available file and version for this print.');
      return;
    }
    if (!Number.isInteger(intent.quantity) || intent.quantity < 1 || intent.quantity > 100) {
      setError('Quantity must be a whole number from 1 to 100.');
      return;
    }

    setBusy(true);
    setError('');
    setMessage('');
    try {
      const selected = selectableFiles
        .filter((file) => selectedIds.has(file.id))
        .map((file) => ({ assetId: file.id, versionId: file.versionId! }));
      const body = { ...intent, projectId: project.id, ...(notes.trim() ? { notes: notes.trim() } : {}) };
      if (mode === 'operator') {
        const serialized = JSON.stringify(body);
        if (key.current?.body !== serialized) key.current = { body: serialized, key: crypto.randomUUID() };
        await apiRequest('/api/fulfillments', { method: 'POST', body: JSON.stringify({ ...body, submissionKey: key.current.key } satisfies SubmitFulfillment) });
        setMessage('Submitted for file selection. Follow this print in Requests.');
        key.current = null;
      } else {
        const payload: SubmitPrintRequest = { ...body, ...(mode === 'files' ? { selected } : { optionId: mode }) };
        const result = await apiRequest<RequestResponse>('/api/requests', { method: 'POST', body: JSON.stringify(payload) });
        setMessage(`Request ${result.request.id} submitted. You can follow it in Requests.`);
      }
      setSelectedIds(new Set());
      setIntent(defaultIntent);
      setNotes('');
    } catch (reason) {
      setError(`Could not submit this request: ${errorMessage(reason)}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="request-form-card" aria-labelledby="request-heading">
      <div>
        <h2 id="request-heading">Request this print</h2>
        <p className="quiet">Choose a set or let the operator confirm the right parts for you.</p>
      </div>
        <form className="request-form" onSubmit={submit}>
          <fieldset disabled={busy}>
          <label>Print option<select aria-label="Print option" value={mode} onChange={e => setChoice(e.target.value)}>
            <option value="operator">Let the operator choose</option>
            {options.data?.items.map(o => <option key={o.id} value={o.id} disabled={!o.available}>{o.name}{o.isDefault ? ' (recommended)' : ''}{!o.available ? ' — unavailable' : ''}</option>)}
            {sourceAccess && selectableFiles.length > 0 && <option value="files">Choose exact files</option>}
          </select></label>
          {options.error && <p role="alert">Could not load print options: {options.error} <button type="button" onClick={options.reload}>Retry options</button></p>}
          {options.data?.items.find(o => o.id === mode)?.variantNote && <p>{options.data.items.find(o => o.id === mode)?.variantNote}</p>}
          <PrintChoices value={intent} onChange={setIntent} />
          <label>Notes <textarea maxLength={2000} onChange={(event) => setNotes(event.target.value)} placeholder="Optional fit, finish, or timing details" rows={2} value={notes} /></label>
          </fieldset>
          {sourceAccess && printFiles.length > 0 && <details open={mode === 'files' || undefined}>
            <summary>Source files and downloads</summary>
            <div className="request-file-options">
              {printFiles.map((file) => {
                const selectable = file.available && Boolean(file.versionId);
                const selectionLabel = `${file.name}${file.variant ? ` (${file.variant})` : ''}`;
                const downloadUrl = safeSameOriginUrl(file.downloadUrl);
                const inputId = `request-file-${file.id}`;
                return (
                  <div className={`request-file-option ${selectable ? '' : 'request-file-option-disabled'}`} key={file.id}>
                    <div className="request-file-summary">
                      <input
                        checked={selectedIds.has(file.id)}
                        disabled={!selectable || busy}
                        id={inputId}
                        onChange={() => { setChoice('files'); toggleFile(file.id); }}
                        type="checkbox"
                      />
                      <div className="file-icon" aria-hidden="true">{file.fileType.toUpperCase().slice(0, 4)}</div>
                      <label htmlFor={inputId}>
                        <strong>{selectionLabel}</strong>
                        <small>{file.relativePath}</small>
                        <small>{file.fileType.toUpperCase()} · {formatSize(file.size)} · {selectable ? 'Current version' : file.available ? 'No requestable version' : 'Source unavailable'}</small>
                      </label>
                      {file.available && (
                        <div className="request-file-actions">
                          <LocalPathControl label="file" path={file.clientPath} />
                          {downloadUrl
                            ? <a className="button button-small button-primary" href={downloadUrl} download>Download</a>
                            : <span className="quiet file-no-download">Download unavailable</span>}
                        </div>
                      )}
                    </div>
                    {file.available && <MeshPreview file={file} />}
                  </div>
                );
              })}
            </div>
          </details>}
          {sourceAccess && selectableFiles.length === 0 && (
            <p className="notice notice-error" role="status">No current file versions can be requested right now.</p>
          )}
          {(error || message) && <p className={`notice ${error ? 'notice-error' : 'notice-success'}`} role={error ? 'alert' : 'status'}>{error || message}</p>}
          <button className="button button-primary" disabled={busy || !project.available} type="submit">{busy ? 'Submitting…' : 'Submit print request'}</button>
          {message && <Link to={operator ? '/queue' : '/requests'}>Track this print</Link>}
        </form>
      {operator && <OptionEditor project={project} options={options.data?.items ?? []} onSaved={options.reload} />}
    </section>
  );
}

function RequestCard({
  request,
  isOperator,
  selectedNextId,
  printers,
  sourceAccess,
  onAction,
  onSelectNext,
}: {
  request: PrintRequest;
  isOperator: boolean;
  selectedNextId?: string | null;
  printers: Printer[];
  sourceAccess: boolean;
  onAction: (request: PrintRequest, action: PrintRequestAction, note?: string, printerId?: string | null) => Promise<boolean>;
  onSelectNext: (requestId: string) => Promise<void>;
}) {
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyRequest, setHistoryRequest] = useState<PrintRequestDetail | null>(null);
  const [confirm, setConfirm] = useState<PrintRequestAction>();
  const [printer, setPrinter] = useState<string>();
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState('');
  const status = request.status.toLowerCase();
  const canCancel = !isOperator && ['requested', 'queued', 'failed'].includes(status);
  const canReview = isOperator && status === 'requested';
  const legacySelection = request.selected.some(s => s.unavailableReason === 'not_printable');
  const canStart = isOperator && status === 'queued' && selectedNextId === request.id;
  const canComplete = isOperator && status === 'printing';
  const requestDate = formatDate(request.createdAt || request.updatedAt);
  const history = historyRequest?.history ?? [];

  async function loadHistory() {
    setHistoryLoading(true);
    setHistoryError('');
    try {
      const result = await apiRequest<RequestResponse>(`/api/requests/${encodeURIComponent(request.id)}`);
      setHistoryRequest(result.request);
    } catch (reason) {
      setHistoryError(`Could not load request history: ${errorMessage(reason)}`);
    } finally {
      setHistoryLoading(false);
    }
  }

  async function act(action: PrintRequestAction) {
    if (['cancel', 'decline', 'complete', 'fail'].includes(action) && confirm !== action) { setConfirm(action); return; }
    setBusy(true);
    try {
      if (await onAction(request, action, note.trim() || undefined, action === 'assign' ? (printer ?? request.printer?.id) || null : undefined)) {
        setNote('');
        setHistoryRequest(null);
        if (historyOpen) await loadHistory();
      }
    } finally {
      setBusy(false);
      setConfirm(undefined);
    }
  }

  return (
    <article className="request-card" id={`request-${request.id}`} aria-label={`${request.projectName} · Request ${request.id}`}>
      <div className="request-card-header">
        <div>
          <h3>{request.projectName || 'Project request'}</h3>
          <small>Request {request.id} · {request.requester?.username}</small>
          {requestDate && <p className="quiet request-date">Submitted {requestDate}</p>}
        </div>
        <span className={`request-status status-${status}`}>{requestStatusLabel(request.status)}</span>
      </div>
      <dl className="request-summary">
        {sourceAccess && <div><dt>Files</dt><dd>{request.selected.length === 0 ? 'No source snapshot available' : request.selected.map((selection) => `${selection.relativePath || selection.name}${(selection.count ?? 1) > 1 ? ` × ${selection.count}` : ''}`).join(', ')}</dd></div>}
        <div><dt>Quantity</dt><dd>{request.quantity}</dd></div>
        {request.optionName && <div><dt>Option</dt><dd>{request.optionName}</dd></div>}
        {request.variantNote && <div><dt>Variant</dt><dd>{request.variantNote}</dd></div>}
        {request.preference && <div><dt>Preference</dt><dd>{preferenceName(request.preference, request.swatch)}</dd></div>}
        {request.printer && <div><dt>Assigned printer</dt><dd>{request.printer.name}</dd></div>}
        {request.material && <div><dt>Material</dt><dd>{request.material}</dd></div>}
        {request.color && <div><dt>Color</dt><dd>{request.color}</dd></div>}
        {request.notes && <div><dt>Notes</dt><dd className="notes-text">{request.notes}</dd></div>}
      </dl>
      {sourceAccess && request.selected.length > 0 && <ul className="request-source-list" aria-label="Requested source snapshots">
        {request.selected.map((selection) => {
          const downloadUrl = safeSameOriginUrl(selection.downloadUrl);
          return <li key={`${selection.assetId}-${selection.versionId}`}>
            <span>{selection.name || selection.relativePath || selection.assetId}{selection.variant ? ` · ${selection.variant}` : ''}</span>
            {downloadUrl ? <a href={downloadUrl} download>Download version</a> : <small>Exact version unavailable</small>}
          </li>;
        })}
      </ul>}
      {request.selected.some((selection) => selection.available === false) && (
        <div className="source-warning" role="status"><p>{unavailableSourceMessage(request.selected.find((selection) => selection.unavailableReason)?.unavailableReason)}</p>
          <p>{!legacySelection && 'Restore the original managed files, then refresh. '}To use different files, close this request and <Link to={`/projects/${request.projectId}`}>choose a new selection</Link>.</p></div>
      )}
      {isOperator && (canReview || status === 'queued' || status === 'printing' || status === 'failed') && (
        <label className="operator-note">Operator note
          <input disabled={busy} maxLength={2000} onChange={(event) => setNote(event.target.value)} placeholder="Optional note for this request" value={note} />
        </label>
      )}
      {isOperator && status === 'queued' && !legacySelection && <div className="printer-assignment">
        <label>Printer<select aria-label="Printer" value={printer ?? request.printer?.id ?? ''} onChange={e => setPrinter(e.target.value)}><option value="">Unassigned</option>{printers.filter(p => p.available || p.id === request.printer?.id).map(p => <option key={p.id} value={p.id} disabled={!p.available}>{p.name}</option>)}</select></label>
        <button className="button button-outline" disabled={busy} onClick={() => void act('assign')}>Assign printer</button></div>}
      {confirm ? <div className="request-actions" role="group" aria-label="Confirm decision">
        <p>{confirm === 'fail' ? 'End this attempt and record the reason?' : `Confirm this decision for ${request.projectName}?`}</p>
        <button className="button button-primary" disabled={busy} onClick={() => void act(confirm)}>Confirm {confirm}</button>
        <button className="button button-quiet" disabled={busy} onClick={() => setConfirm(undefined)}>Go back</button></div> : <div className="request-actions">
        {canCancel && <button className="button button-outline" disabled={busy} onClick={() => void act('cancel')} type="button">Cancel request</button>}
        {canReview && <>
          <button className="button button-primary" disabled={busy} onClick={() => void act('approve')} type="button">Approve and queue</button>
          <button className="button button-outline" disabled={busy} onClick={() => void act('decline')} type="button">Decline</button>
        </>}
        {isOperator && status === 'queued' && legacySelection && <button className="button button-outline" disabled={busy} onClick={() => void act('decline')}>Decline</button>}
        {isOperator && status === 'queued' && !legacySelection && selectedNextId !== request.id && <button className="button button-outline" disabled={busy} onClick={() => void onSelectNext(request.id)} type="button">Choose next</button>}
        {canStart && !legacySelection && <button className="button button-primary" disabled={busy} onClick={() => void act('start')} type="button">Mark printing</button>}
        {canComplete && <button className="button button-primary" disabled={busy} onClick={() => void act('complete')} type="button">Mark completed</button>}
        {canComplete && <button className="button button-outline" disabled={busy || !note.trim()} onClick={() => void act('fail')}>Record failure</button>}
        {canComplete && <small>To record a failure, enter a reason in the operator note.</small>}
        {isOperator && status === 'failed' && <><button className="button button-primary" disabled={busy} onClick={() => void act('retry')}>Retry print</button>
          <button className="button button-quiet" disabled={busy} onClick={() => void act('decline')}>Decline</button></>}
      </div>}
      <details className="request-history" onToggle={(event) => {
        const open = event.currentTarget.open;
        setHistoryOpen(open);
        if (open && !historyRequest && !historyLoading) void loadHistory();
      }}>
          <summary>Request history</summary>
          {historyLoading && <p role="status">Loading request history…</p>}
          {historyError && <p role="alert">{historyError} <button className="text-button" onClick={() => void loadHistory()} type="button">Retry history</button></p>}
          {!historyLoading && !historyError && history && history.length > 0 && <ol>
            {history.map((entry, index) => <li key={entry.id ?? index}>
              <strong>{requestHistoryLabel(entry)}</strong>
              {entry.actor?.username && <span> by {entry.actor.username}</span>}
              {formatDate(entry.createdAt) && <time> · {formatDate(entry.createdAt)}</time>}
              {sourceAccess && entry.note && <p>{entry.note}</p>}
            </li>)}
          </ol>}
          {!historyLoading && !historyError && history.length === 0 && <p>No history has been recorded yet.</p>}
          {!!historyRequest?.attempts?.length && <><h4>Print attempts</h4><ol>{historyRequest.attempts.map(a => <li key={a.id}>{a.status} · {a.printer?.name || 'Unassigned'} · {formatDate(a.startedAt)}{sourceAccess && a.reason && ` · ${a.reason}`}</li>)}</ol></>}
        </details>
    </article>
  );
}

function RequestsPage({ user }: { user: User }) {
  const isOperator = user.role === 'operator';
  const [requests, setRequests] = useState<PrintRequest[]>([]);
  const [queue, setQueue] = useState<PrintRequest[]>([]);
  const [revision, setRevision] = useState<number>();
  const [selectedNextId, setSelectedNextId] = useState<string | null>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [queueDirty, setQueueDirty] = useState(false);
  const [queueBusy, setQueueBusy] = useState(false);
  const [pending, setPending] = useState<PendingFulfillment[]>([]);
  const [preflightIssues, setPreflightIssues] = useState<Record<string, string>>({});
  const [settings, setSettings] = useState<PrintSettings>();
  const [historyPage, setHistoryPage] = useState(0);
  const [historyTotal, setHistoryTotal] = useState(0);
  const [loaded, setLoaded] = useState(false);
  const [loadedView, setLoadedView] = useState(0);
  const latestLoad = useRef(0);

  async function load() {
    const sequence = ++latestLoad.current;
    setLoading(true);
    setError('');
    try {
      const [requestsResult, pendingResult, queueResult, farm] = await Promise.all([
        isOperator ? apiRequest<PrintRequestPage>(historyPage ? `/api/requests?scope=history&page=${historyPage}&pageSize=20` : '/api/requests?scope=active')
          : apiRequest<Pick<PrintRequestPage, 'items'>>('/api/requests'),
        apiRequest<{items: PendingFulfillment[]}>('/api/fulfillments'),
        isOperator ? apiRequest<QueueResponse>('/api/requests/queue') : undefined,
        isOperator ? apiRequest<PrintSettings>('/api/print-settings') : undefined,
      ]);
      if (sequence !== latestLoad.current) return;
      setLoaded(true); setLoadedView(historyPage);
      setRequests(requestsResult.items);
      setPending(pendingResult.items); setSettings(farm); setHistoryTotal('total' in requestsResult && typeof requestsResult.total === 'number' ? requestsResult.total : requestsResult.items.length);
      if (queueResult) {
        setQueue(queueResult.items);
        setRevision(queueResult.revision);
        setSelectedNextId(queueResult.selectedNextId ?? null);
        setQueueDirty(false);
      }
    } catch (reason) {
      if (sequence === latestLoad.current) setError(`Could not load requests: ${errorMessage(reason)}`);
    } finally {
      if (sequence === latestLoad.current) setLoading(false);
    }
  }

  useEffect(() => {
    void load();
    return () => { latestLoad.current++; };
  }, [isOperator, refresh, historyPage]);

  useEffect(() => {
    if (!queueDirty) return;
    const beforeUnload = (event: BeforeUnloadEvent) => event.preventDefault();
    const beforeLink = (event: MouseEvent) => {
      if (event.target instanceof Element && event.target.closest('a[href]') && !window.confirm('Leave without saving the queue order?')) {
        event.preventDefault(); event.stopPropagation();
      }
    };
    window.addEventListener('beforeunload', beforeUnload);
    document.addEventListener('click', beforeLink, true);
    return () => { window.removeEventListener('beforeunload', beforeUnload); document.removeEventListener('click', beforeLink, true); };
  }, [queueDirty]);

  async function refreshAfterConflict() {
    setMessage('The queue changed elsewhere, so the latest queue has been loaded.');
    setRefresh((value) => value + 1);
  }

  async function performAction(request: PrintRequest, action: PrintRequestAction, note?: string, printerId?: string | null) {
    setError('');
    setMessage('');
    if (isOperator && queueDirty) {
      setError('Save queue order before updating requests.');
      return false;
    }
    if (queueBusy || loading) {
      setError('Wait for the queue update before changing a request.');
      return false;
    }
    try {
      await apiRequest<RequestResponse>(`/api/requests/${encodeURIComponent(request.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({
          action,
          ...(printerId !== undefined ? { printerId } : {}),
          ...(note ? { note } : {}),
          ...(revision !== undefined && action !== 'cancel' ? { expectedRevision: revision } : {}),
        }),
      });
      const outcome = {
        approve: 'approved and queued', decline: 'declined', cancel: 'canceled',
        start: 'started printing', complete: 'completed', assign: 'printer assignment updated', fail: 'marked failed', retry: 'queued for retry',
      }[action];
      setMessage(`Request ${request.id} ${outcome}.`);
      setPreflightIssues(current => { const next = { ...current }; delete next[request.id]; return next; });
      setRefresh((value) => value + 1);
      return true;
    } catch (reason) {
      if (reason instanceof ApiError && reason.status === 409 && reason.currentRevision !== undefined) {
        setError(`Request was not updated: ${reason.message}. Review the refreshed queue before retrying.`);
        setRefresh(value => value + 1);
        return false;
      }
      if (['approve', 'start', 'retry'].includes(action) && reason instanceof ApiError &&
          [404, 409, 410, 503].includes(reason.status) && /file|source|storage|library|version|asset/i.test(reason.message)) {
        setPreflightIssues(current => ({ ...current, [request.id]: reason.message }));
        setError(`Cannot ${action} this print: ${reason.message}. Restore the original managed files and retry, or close this request and choose new files.`);
      } else setError(`Could not update request: ${errorMessage(reason)}`);
      return false;
    }
  }

  async function chooseNext(requestId: string) {
    if (revision === undefined || loading) return;
    if (queueDirty) {
      setError('Save queue order before choosing the next print.');
      return;
    }
    if (queueBusy) return;
    setQueueBusy(true);
    setError('');
    setMessage('');
    try {
      const result = await apiRequest<QueueResponse>('/api/requests/queue/next', {
        method: 'POST',
        body: JSON.stringify({ requestId, expectedRevision: revision }),
      });
      setQueue(result.items);
      setRevision(result.revision);
      setSelectedNextId(result.selectedNextId ?? requestId);
      setMessage('Next print updated.');
    } catch (reason) {
      if (reason instanceof ApiError && reason.currentRevision !== undefined) {
        setMessage(`Next print was not changed: ${reason.message}. Review the refreshed queue.`);
        setRefresh(value => value + 1);
      }
      else setError(`Could not choose the next print: ${errorMessage(reason)}`);
    } finally {
      setQueueBusy(false);
    }
  }

  function moveQueueItem(index: number, direction: -1 | 1) {
    if (loading || queueBusy) return;
    const destination = index + direction;
    if (destination < 0 || destination >= queue.length) return;
    setQueue((current) => {
      const next = [...current];
      [next[index], next[destination]] = [next[destination], next[index]];
      return next;
    });
    setQueueDirty(true);
  }

  async function saveQueueOrder() {
    if (revision === undefined) return;
    setQueueBusy(true);
    setError('');
    setMessage('');
    try {
      const result = await apiRequest<QueueResponse>('/api/requests/queue', {
        method: 'PUT',
        body: JSON.stringify({ orderedIds: queue.map((request) => request.id), expectedRevision: revision }),
      });
      setQueue(result.items);
      setRevision(result.revision);
      setSelectedNextId(result.selectedNextId ?? null);
      setQueueDirty(false);
      setMessage('Queue order saved.');
    } catch (reason) {
      if (reason instanceof ApiError && reason.status === 409) await refreshAfterConflict();
      else setError(`Could not reorder the queue: ${errorMessage(reason)}`);
    } finally {
      setQueueBusy(false);
    }
  }

  if (loading && (!loaded || historyPage !== loadedView)) return <section className="requests-state" aria-live="polite"><span className="spinner" />Loading requests…</section>;
  if (error && (!loaded || historyPage !== loadedView)) return <section className="requests-state"><p className="notice notice-error" role="alert">{error}</p><button className="button button-outline" onClick={() => setRefresh((value) => value + 1)} type="button">Try again</button></section>;

  const sourceAccess = isOperator || user.canAccessSourceFiles !== false;
  const changed = () => setRefresh(n => n + 1);
  const blocked = (r: PrintRequest) => r.status === 'failed' || !!preflightIssues[r.id] || r.selected.some(s => !s.available);
  const groups: [string, PrintRequest[]][] = !isOperator ? [['Print requests', requests]] : historyPage ? [['History', requests]] : [
    ['Needs review', requests.filter(r => r.status === 'requested' && !blocked(r))],
    ['Ready', queue.filter(r => !blocked(r))],
    ['Printing', requests.filter(r => r.status === 'printing' && !blocked(r))],
    ['Blocked', requests.filter(blocked)],
  ];
  return (
    <main className="content-wrap requests-page">
      <section className="requests-heading">
        <div><h1>{isOperator ? 'Print queue' : 'Your requests'}</h1><p>{isOperator ? 'Review requests, set the queue order, and record each print’s progress.' : 'Follow your links and prints from submission through completion.'}</p></div>
        <button className="button button-outline" disabled={loading || queueBusy || queueDirty} onClick={changed} type="button">Refresh</button>
      </section>
      {(error || message) && <p className={`notice ${error ? 'notice-error' : 'notice-success'}`} role={error ? 'alert' : 'status'}>{error || message}</p>}
      {isOperator && <nav className="operation-tabs" aria-label="Queue views"><button aria-pressed={!historyPage} disabled={queueDirty || queueBusy} onClick={() => setHistoryPage(0)}>Active work</button><button aria-pressed={!!historyPage} disabled={queueDirty || queueBusy} onClick={() => setHistoryPage(1)}>History</button></nav>}
      {isOperator && !historyPage && <section className="queue-panel" aria-labelledby="queue-heading">
        <div className="section-heading"><h2 id="queue-heading">Queue order</h2>{queueDirty && <><button className="button button-primary" disabled={queueBusy} onClick={() => void saveQueueOrder()} type="button">Save queue order</button><button className="button button-quiet" disabled={queueBusy} onClick={changed}>Discard order</button></>}</div>
        {queue.length === 0 ? <p className="empty-note">No approved prints are waiting in the queue.</p> : <ol className="queue-list">
          {queue.map((request, index) => <li key={request.id}>
            <span className="queue-position">{index + 1}</span>
            <span className="queue-title"><strong>{request.projectName || request.id}</strong><small>Request {request.id.slice(0, 8)} · {request.requester?.username || 'Household member'} · {request.quantity} · {request.selected.map((selection) => selection.name || selection.relativePath || selection.assetId).join(', ')}</small></span>
            {selectedNextId === request.id && <span className="next-badge">Next</span>}
            <span className="queue-controls"><button aria-label={`Move ${request.id} earlier`} className="button button-small button-quiet" disabled={loading || queueBusy || index === 0} onClick={() => moveQueueItem(index, -1)} type="button">Earlier</button><button aria-label={`Move ${request.id} later`} className="button button-small button-quiet" disabled={loading || queueBusy || index === queue.length - 1} onClick={() => moveQueueItem(index, 1)} type="button">Later</button></span>
          </li>)}
        </ol>}
      </section>}
      {groups.map(([title, items]) => <section className="request-list-section" key={title} aria-label={title}>
        <div className="section-heading"><h2>{title}</h2></div>
        {(title === 'Needs review' || !isOperator) && pending.map(p => <FulfillmentReview key={p.id} item={p} revision={isOperator ? revision : undefined} disabled={loading || queueDirty || queueBusy} onSaved={changed} onConflict={changed} />)}
        {!items.length && (!(title === 'Needs review' || !isOperator) || !pending.length) && <p className="empty-note">No {title.toLowerCase()} items.</p>}
        {title === 'Blocked' && items.some(r => preflightIssues[r.id]) && <p className="source-warning">A file check failed. Restore the original managed files, then retry the action. A different file requires a new request.</p>}
        <div className="request-list">{items.map(request => <RequestCard key={request.id} isOperator={isOperator} sourceAccess={sourceAccess} printers={settings?.printers ?? []} onAction={performAction} onSelectNext={chooseNext} request={request} selectedNextId={selectedNextId} />)}</div>
      </section>)}
      {!!historyPage && <nav aria-label="Request history pages"><button disabled={historyPage === 1} onClick={() => setHistoryPage(historyPage - 1)}>Previous history</button> Page {historyPage} <button disabled={historyPage * 20 >= historyTotal} onClick={() => setHistoryPage(historyPage + 1)}>Next history</button></nav>}
      {settings && !historyPage && !queueDirty && <FarmSettings settings={settings} onChanged={changed} />}
      {!isOperator && <OwnedImports refresh={refresh} />}
    </main>
  );
}

function ProjectDetail({
  projectId,
  user,
  onBack,
}: {
  projectId: string;
  user: User;
  onBack: () => void;
}) {
  const [project, setProject] = useState<ProjectResponse['project'] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [actionError, setActionError] = useState('');
  const [actionMessage, setActionMessage] = useState('');
  const [actionBusy, setActionBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const isOperator = user.role === 'operator';

  async function loadProject(signal?: AbortSignal) {
    const result = await apiRequest<ProjectResponse>(`/api/catalog/projects/${encodeURIComponent(projectId)}`, { signal });
    setProject(result.project);
  }

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError('');
    setProject(null);
    loadProject(controller.signal)
      .catch((reason: unknown) => {
        if (!controller.signal.aborted) setError(errorMessage(reason));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [projectId]);

  async function saveMetadata(metadata: Pick<Project, 'description' | 'tags' | 'designer' | 'sourceUrl' | 'license' | 'notes' | 'englishTitle'>) {
    setActionBusy(true);
    setActionError('');
    setActionMessage('');
    try {
      await apiRequest(`/api/catalog/projects/${encodeURIComponent(projectId)}`, {
        method: 'PATCH',
        body: JSON.stringify(metadata),
      });
      await loadProject();
      setEditing(false);
      setActionMessage('Project metadata saved.');
    } catch (reason) {
      setActionError(errorMessage(reason));
    } finally {
      setActionBusy(false);
    }
  }

  if (loading) {
    return <section className="detail-state" aria-live="polite"><span className="spinner" />Loading project…</section>;
  }
  if (error) {
    return (
      <section className="detail-state">
        <p className="notice notice-error" role="alert">Could not load this project: {error}</p>
        <button className="button button-quiet" onClick={onBack} type="button">Back to projects</button>
      </section>
    );
  }
  if (!project) return null;

  const sourceAccess = isOperator || user.canAccessSourceFiles !== false;
  const files = [...(project.files || [])].sort((left, right) =>
    naturalCompare.compare(left.relativePath || left.name, right.relativePath || right.name));
  const otherFiles = files.filter((file) => !requestableFileTypes.has(file.fileType.toLowerCase()));
  const sourceUrl = project.sourceUrl && /^https?:\/\//i.test(project.sourceUrl) ? project.sourceUrl : undefined;

  return (
    <section className="project-detail" aria-labelledby="detail-title">
      <button className="back-link" onClick={onBack} type="button"><span aria-hidden="true">←</span> All projects</button>
      <div className="detail-heading">
        <div>
          <p className="project-category">{[project.category, project.subcategory].filter(Boolean).join(' / ') || 'Uncategorized'}</p>
          <h1 id="detail-title">{project.name}</h1>
          <p className="detail-description">{project.description || 'No description has been added yet.'}</p>
        </div>
        {isOperator && (
          <div className="operator-actions">
            <button className="button button-quiet" disabled={actionBusy} onClick={() => setEditing((value) => !value)} type="button">
              {editing ? 'Close editor' : 'Edit metadata'}
            </button>
          </div>
        )}
      </div>
      {(actionError || actionMessage) && (
        <p className={`notice ${actionError ? 'notice-error' : 'notice-success'}`} role={actionError ? 'alert' : 'status'}>
          {actionError || actionMessage}
        </p>
      )}
      {editing && isOperator && (
        <MetadataEditor project={project} onSave={saveMetadata} busy={actionBusy} onCancel={() => setEditing(false)} />
      )}
      {isOperator && <SourceDiscovery key={project.id} projectId={project.id} request={apiRequest} />}

      <div className="detail-layout">
        <div className="detail-main">
          <div className="detail-preview">
            <ProjectPreview url={project.previewUrl} alt={`Preview of ${project.name}`} />
          </div>
          <RequestForm project={project} sourceAccess={sourceAccess} operator={isOperator} />
          {sourceAccess && otherFiles.length > 0 && <section className="files-section" aria-labelledby="files-heading">
            <div className="section-heading">
              <div><p className="eyebrow">Reference material</p><h2 id="files-heading">Other Files</h2></div>
              <span className="quiet">{otherFiles.length} {otherFiles.length === 1 ? 'file' : 'files'}</span>
            </div>
            <ul className="file-list">
                {otherFiles.map((file) => {
                  const downloadUrl = safeSameOriginUrl(file.downloadUrl);
                  return (
                    <li className={`file-row ${file.available ? '' : 'file-row-unavailable'}`} key={file.id}>
                      <div className="file-icon" aria-hidden="true">{file.fileType.toUpperCase().slice(0, 4)}</div>
                      <div className="file-copy">
                        <strong>{file.name}</strong>
                        <span className="file-path">{file.relativePath}</span>
                        <span className="file-meta">{file.fileType.toUpperCase()} · {formatSize(file.size)}{file.variant ? ` · ${file.variant}` : ''}</span>
                      </div>
                      {file.available
                        ? <div className="file-actions">
                          <LocalPathControl label="file" path={file.clientPath} />
                          {downloadUrl
                            ? <a className="button button-small button-primary" href={downloadUrl} download>Download</a>
                            : <span className="quiet file-no-download">Download unavailable</span>}
                        </div>
                        : <span className="unavailable-label">Source unavailable</span>}
                    </li>
                  );
                })}
              </ul>
          </section>}
        </div>
        <aside className="detail-aside" aria-label="Project information">
          <section className="info-card">
            <div className="info-card-header"><h2>Project info</h2><span className={project.available ? 'availability available' : 'availability unavailable'}>{project.available ? 'Available' : 'Unavailable'}</span></div>
            <dl>
              <div><dt>Category</dt><dd>{[project.category, project.subcategory].filter(Boolean).join(' / ') || 'Uncategorized'}</dd></div>
              {project.designer && <div><dt>Designer</dt><dd>{project.designer}</dd></div>}
              {project.originalName !== project.name && <div><dt>Original title</dt><dd>{project.originalName}</dd></div>}
              {project.license && <div><dt>License</dt><dd>{project.license}</dd></div>}
              {sourceUrl && <div><dt>Source</dt><dd><a href={sourceUrl} rel="noreferrer" target="_blank">{sourceUrl}</a></dd></div>}
              {isOperator && project.notes && <div><dt>Notes</dt><dd className="notes-text">{project.notes}</dd></div>}
            </dl>
            {sourceAccess && <LocalPathControl label="project" path={project.clientPath} />}
            {project.available && files.length === 0 && <p className="quiet small-note">No managed files are available. Ask an operator to inspect the import or migration.</p>}
          </section>
          {project.tags && project.tags.length > 0 && (
            <section className="info-card">
              <h2>Tags</h2>
              <div className="tag-list">{project.tags.map((tag) => <span className="tag" key={tag}>{tag}</span>)}</div>
            </section>
          )}
        </aside>
      </div>
    </section>
  );
}

function RoutedApp() {
  const location = useLocation();
  const navigate = useNavigate();
  const projectMatch = matchPath('/projects/:projectId', location.pathname);
  const selectedProjectId = projectMatch?.params.projectId ?? null;
  const activeView = location.pathname === '/settings/ai' ? 'ai-settings' : location.pathname === '/import-library' ? 'library-import' : location.pathname === '/manage-library' ? 'management' : location.pathname === '/imports' ? 'imports' : location.pathname === '/requests' || location.pathname === '/queue' ? 'requests' : 'library';
  const [user, setUser] = useState<User | null>(null);
  const [authLoading, setAuthLoading] = useState(true);
  const [authBusy, setAuthBusy] = useState(false);
  const [authError, setAuthError] = useState('');
  const [connectionError, setConnectionError] = useState('');
  const [searchText, setSearchText] = useState('');
  const [searchTerm, setSearchTerm] = useState('');
  const [category, setCategory] = useState('');
  const [fileType, setFileType] = useState('');
  const [page, setPage] = useState(1);
  const [catalog, setCatalog] = useState<CatalogResponse | null>(null);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [catalogError, setCatalogError] = useState('');
  const [catalogRefresh, setCatalogRefresh] = useState(0);
  const catalogEndRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    apiRequest<{ user: User }>('/api/auth/me', { signal: controller.signal })
      .then((result) => setUser(result.user))
      .catch((reason: unknown) => {
        if (controller.signal.aborted) return;
        if (reason instanceof ApiError && reason.status === 401) {
          setUser(null);
          return;
        }
        setConnectionError(`Household service unavailable: ${errorMessage(reason)}`);
      })
      .finally(() => {
        if (!controller.signal.aborted) setAuthLoading(false);
      });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    const knownPath = location.pathname === '/' || location.pathname === '/settings/ai' || location.pathname === '/requests' || location.pathname === '/queue' || location.pathname === '/imports' || location.pathname === '/manage-library' || location.pathname === '/import-library'
      || Boolean(projectMatch);
    if (!knownPath) navigate('/', { replace: true });
  }, [location.pathname, navigate, projectMatch]);

  useEffect(() => {
    if (!user || selectedProjectId || activeView !== 'library') return;
    const controller = new AbortController();
    const params = new URLSearchParams({
      q: searchTerm,
      page: String(page),
      pageSize: String(pageSize),
    });
    if (category) params.set('category', category);
    if (fileType) params.set('fileType', fileType);
    setCatalogLoading(true);
    setCatalogError('');
    apiRequest<CatalogResponse>(`/api/catalog/projects?${params}`, { signal: controller.signal })
      .then((result) => {
        setCatalog((current) => {
          if (page === 1 || !current) return result;
          const existingIds = new Set(current.items.map((project) => project.id));
          return {
            ...result,
            items: [...current.items, ...result.items.filter((project) => !existingIds.has(project.id))],
          };
        });
        setConnectionError('');
      })
      .catch((reason: unknown) => {
        if (controller.signal.aborted) return;
        setCatalogError(errorMessage(reason));
        setConnectionError('Catalog service unavailable.');
      })
      .finally(() => {
        if (!controller.signal.aborted) setCatalogLoading(false);
      });
    return () => controller.abort();
  }, [user, selectedProjectId, activeView, searchTerm, category, fileType, page, catalogRefresh]);

  const totalPages = useMemo(
    () => Math.max(1, Math.ceil((catalog?.total || 0) / pageSize)),
    [catalog?.total],
  );

  useEffect(() => {
    const target = catalogEndRef.current;
    if (!target || !user || selectedProjectId || activeView !== 'library' || catalogLoading
      || page >= totalPages || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        observer.disconnect();
        setPage((current) => Math.min(totalPages, current + 1));
      }
    }, { rootMargin: '500px 0px' });
    observer.observe(target);
    return () => observer.disconnect();
  }, [activeView, catalogLoading, page, selectedProjectId, totalPages, user]);

  async function login(username: string, password: string) {
    setAuthBusy(true);
    setAuthError('');
    setConnectionError('');
    try {
      const result = await apiRequest<{ user: User }>('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ username, password }),
      });
      setUser(result.user);
    } catch (reason) {
      setAuthError(errorMessage(reason));
    } finally {
      setAuthBusy(false);
    }
  }

  async function logout() {
    setAuthBusy(true);
    setAuthError('');
    try {
      await apiRequest('/api/auth/logout', { method: 'POST' });
      setUser(null);
      setCatalog(null);
      navigate('/');
    } catch (reason) {
      setAuthError(`Could not sign out: ${errorMessage(reason)}`);
    } finally {
      setAuthBusy(false);
    }
  }

  if (authLoading) {
    return <main className="loading-shell" aria-live="polite"><span className="spinner" />Checking household session…</main>;
  }
  if (!user) {
    return (
      <LoginForm
        onLogin={login}
        busy={authBusy}
        error={authError || connectionError}
      />
    );
  }

  return (
    <div className="app-shell">
      <header className="topbar">
        <Link className="brand" to="/" aria-label="Print Pantry home">
          <span className="brand-mark" aria-hidden="true">P</span>
          <span>Print Pantry</span>
        </Link>
        <nav className="topbar-nav" aria-label="Main navigation">
          <Link className={activeView === 'library' ? 'nav-link active' : 'nav-link'} to="/">Library</Link>
          <Link className={activeView === 'requests' ? 'nav-link active' : 'nav-link'} to={user.role === 'operator' ? '/queue' : '/requests'}>{user.role === 'operator' ? 'Queue' : 'Requests'}</Link>
          <Link className={activeView === 'imports' ? 'nav-link active' : 'nav-link'} aria-current={activeView === 'imports' ? 'page' : undefined} to="/imports">Imports</Link>
          {user.role === 'operator' && <Link className={activeView === 'management' ? 'nav-link active' : 'nav-link'}
            aria-current={activeView === 'management' ? 'page' : undefined} to="/manage-library">Manage library</Link>}
          {user.role === 'operator' && <Link className={activeView === 'ai-settings' ? 'nav-link active' : 'nav-link'} to="/settings/ai">AI settings</Link>}
        </nav>
        <div className="account-menu">
          <span className="user-avatar" aria-hidden="true">{user.username.slice(0, 1).toUpperCase()}</span>
          <span className="account-name">{user.username}<small>{user.role}</small></span>
          <button className="button button-quiet signout-button" disabled={authBusy} onClick={() => void logout()} type="button">Sign out</button>
        </div>
      </header>

      {authError && <div className="global-notice notice-error" role="alert">{authError}</div>}
      {connectionError && <div className="global-notice notice-error" role="alert">{connectionError}</div>}

      {activeView === 'ai-settings'
        ? <main className="content-wrap">{user.role === 'operator' ? <AiSettings request={apiRequest} /> : <p role="alert">AI settings require operator access.</p>}</main>
        : activeView === 'library-import'
        ? user.role === 'operator' ? <main className="content-wrap"><LibraryImport request={apiRequest} /></main> : <main className="content-wrap"><p className="notice notice-error" role="alert">Library import requires operator access.</p><Link to="/">Back to library</Link></main>
        : activeView === 'management'
        ? user.role === 'operator' ? <LibraryManagement request={apiRequest} /> : <main className="content-wrap"><p className="notice notice-error" role="alert">Library management requires operator access.</p><Link to="/">Back to library</Link></main>
        : activeView === 'imports'
        ? <ImportQueue user={user} />
        : activeView === 'requests'
        ? <RequestsPage user={user} />
        : selectedProjectId
        ? <main className="content-wrap">
          <ProjectDetail
            projectId={selectedProjectId}
            user={user}
            onBack={() => navigate('/')}
          />
        </main>
        : <main className="content-wrap" id="projects">
          <section className="catalog-section" aria-labelledby="catalog-heading">
            <div className="catalog-title-row">
              <div>
                <h1 id="catalog-heading">Browse projects</h1>
                <p className="quiet">Choose from the library or request a model by link.</p>
              </div>
              <div className="catalog-actions">
                <Link className="button button-primary" to="/imports#add">Add New Print</Link>
              </div>
            </div>

            <form className="filter-bar" onSubmit={(event) => { event.preventDefault(); setPage(1); setSearchTerm(searchText.trim()); }}>
              <label className="search-field">
                <span aria-hidden="true" className="search-icon">⌕</span>
                <input
                  aria-label="Search projects"
                  placeholder="Search projects, files, and tags…"
                  value={searchText}
                  onChange={(event) => setSearchText(event.target.value)}
                />
                {searchText && <button aria-label="Clear search text" className="clear-search" onClick={() => { setSearchText(''); setSearchTerm(''); setPage(1); }} type="button">×</button>}
              </label>
              <label className="filter-select">
                <span className="sr-only">Filter by category</span>
                <select aria-label="Filter by category" onChange={(event) => { setCategory(event.target.value); setPage(1); }} value={category}>
                  <option value="">All categories</option>
                  {(catalog?.categories || []).map((item) => <option key={item} value={item}>{item}</option>)}
                </select>
              </label>
              <label className="filter-select">
                <span className="sr-only">Filter by file type</span>
                <select aria-label="Filter by file type" onChange={(event) => { setFileType(event.target.value); setPage(1); }} value={fileType}>
                  <option value="">All file types</option>
                  {(catalog?.fileTypes || []).map((item) => <option key={item} value={item}>{item.toUpperCase()}</option>)}
                </select>
              </label>
              <button className="button button-primary search-button" type="submit">Search</button>
            </form>

            <div className="result-line">
              <span>{catalog ? `${catalog.total} ${catalog.total === 1 ? 'project' : 'projects'}` : 'Projects'}</span>
              {(searchTerm || category || fileType) && (
                <button className="text-button" onClick={() => { setSearchText(''); setSearchTerm(''); setCategory(''); setFileType(''); setPage(1); }} type="button">
                  Clear filters
                </button>
              )}
            </div>

            {catalogError && (
              <div className="catalog-state state-error" role="alert">
                <span className="state-illustration" aria-hidden="true">!</span>
                <h3>We couldn’t reach the library</h3>
                <p>{catalogError}</p>
                <button className="button button-outline" onClick={() => setCatalogRefresh((value) => value + 1)} type="button">Try again</button>
              </div>
            )}
            {catalogLoading && !catalogError && !catalog && (
              <div className="catalog-state" aria-live="polite"><span className="spinner" /><p>Gathering your projects…</p></div>
            )}
            {!catalogLoading && !catalogError && catalog && catalog.items.length === 0 && (
              <div className="catalog-state">
                <span className="state-illustration" aria-hidden="true">⌕</span>
                <h3>{searchTerm || category || fileType ? 'No projects match those filters' : 'Your library is ready for a first project'}</h3>
                <p>{searchTerm || category || fileType ? 'Try a different search or clear a filter.' : 'When projects are added and indexed, they’ll show up here.'}</p>
                {(searchTerm || category || fileType) && <button className="button button-outline" onClick={() => { setSearchText(''); setSearchTerm(''); setCategory(''); setFileType(''); setPage(1); }} type="button">Clear filters</button>}
              </div>
            )}
            {!catalogError && catalog && catalog.items.length > 0 && (
              <>
                <div className="project-grid">
                  {catalog.items.map((project) => (
                    <ProjectCard key={project.id} project={project} onOpen={() => navigate(`/projects/${project.id}`)}
                      onTag={tag => { setPage(1); setSearchText(tag); setSearchTerm(tag); }} />
                  ))}
                </div>
                <div className="catalog-load-more" ref={catalogEndRef}>
                  {catalogLoading
                    ? <><span className="spinner" /><span role="status">Loading more projects…</span></>
                    : page < totalPages
                    ? <button className="button button-outline" onClick={() => setPage((value) => Math.min(totalPages, value + 1))} type="button">Load more</button>
                    : <span>All {catalog.total} projects loaded</span>}
                  <small>{catalog.items.length} of {catalog.total}</small>
                </div>
              </>
            )}
          </section>
          <footer className="app-footer"><span>Print Pantry</span><span>Made with care for makers.</span></footer>
        </main>}
    </div>
  );
}

function App() {
  return <BrowserRouter><RoutedApp /></BrowserRouter>;
}

export { App };
