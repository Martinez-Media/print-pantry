import { useCallback, useEffect, useState } from 'react';
import { BrowserRouter, Link, matchPath, Navigate, useLocation, useNavigate } from 'react-router-dom';
import { RequestsPage } from './RequestsPage.js';
import { useCatalog } from './useCatalog.js';
import { FilePreview, GalleryPreview, ProjectPreview } from './ProjectPreview.js';
import { ImportQueue } from './ImportQueue.js';
import { SourceDiscovery } from './SourceDiscovery.js';
import { ProjectFileEditor } from './ProjectFileEditor.js';
import { SettingsPage } from './SettingsPage.js';
import { LibraryImport } from './LibraryImport.js';
import { LibraryReviewPage } from './LibraryReview.js';
import type {
  CatalogProjectDetail, CatalogProjectSummary, PrintOption, PrintRequestDetail,
  SessionUser as User, SubmitFulfillment, SubmitPrintRequest,
} from '@print-pantry/contracts';
import { ApiError, apiRequest, errorMessage, safeSameOriginUrl, useResource } from './api.js';
import { useSubmissionKey } from './useSubmissionKey.js';
import { defaultIntent, PrintChoices, usePrintSettings } from './PrintChoices.js';
import { OptionEditor } from './PrintOperations.js';

type RequestResponse = { request: PrintRequestDetail };
type Project = CatalogProjectDetail;
type ProjectResponse = { project: Project };

function withProjectFiles(project: Project, current: Project, incoming: Project): Project {
  // Published variants are additive. Either concurrent read can finish last.
  const source = current.files.length > incoming.files.length ? current : incoming;
  return { ...project, files: source.files, assetCount: source.assetCount, previewUrl: source.previewUrl };
}

const requestableFileTypes = new Set(['mesh', 'source', 'print']);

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
    </main>
  );
}

function ProjectCard({ project, index, onOpen, onTag }: { project: CatalogProjectSummary; index: number; onOpen: () => void; onTag: (tag: string) => void }) {
  return (
    <article className="project-card">
      <button className="project-card-button" onClick={onOpen} type="button" aria-label={`Open ${project.name}`}>
        <span className="project-image">
          <GalleryPreview url={project.previewUrl} index={index} />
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

type MetadataPatch = Partial<Pick<Project, 'description' | 'tags' | 'designer' | 'sourceUrl' | 'license' | 'notes' | 'englishTitle'>>;

function MetadataEditor({
  project,
  onSave,
  busy,
  conflict,
  onCancel,
}: {
  project: Project;
  onSave: (metadata: MetadataPatch & { metadataVersion: string }) => Promise<void>;
  busy: boolean;
  conflict: boolean;
  onCancel: () => void;
}) {
  const [designer, setDesigner] = useState(project.designer || '');
  const [englishTitle, setEnglishTitle] = useState(project.englishTitle ?? '');
  const [sourceUrl, setSourceUrl] = useState(project.sourceUrl || '');
  const [license, setLicense] = useState(project.license || '');
  const [notes, setNotes] = useState(project.notes || '');
  const [description, setDescription] = useState(project.description || '');
  const [tags, setTags] = useState((project.tags || []).join(', '));

  const changes: MetadataPatch = {};
  const text = { description, designer, sourceUrl, license, notes };
  for (const key of Object.keys(text) as (keyof typeof text)[]) {
    if (text[key] !== (project[key] ?? '')) changes[key] = text[key] || null;
  }
  if (tags !== project.tags.join(', ')) {
    const next = tags.split(',').map(tag => tag.trim()).filter(Boolean);
    if (next.length !== project.tags.length || next.some((tag, index) => tag !== project.tags[index])) changes.tags = next;
  }
  if (englishTitle !== (project.englishTitle ?? '') && englishTitle.trim() !== (project.englishTitle ?? '')) {
    changes.englishTitle = englishTitle.trim() || null;
  }
  const canSave = !busy && !conflict && Object.keys(changes).length > 0;

  return (
    <form className="metadata-form" onSubmit={event => {
      event.preventDefault();
      if (canSave && project.metadataVersion) void onSave({ ...changes, metadataVersion: project.metadataVersion });
    }}>
      <h3>Edit project metadata</h3>
      <label>English display title<input maxLength={256} placeholder={project.originalName} value={englishTitle} onChange={(event) => setEnglishTitle(event.target.value)} /></label>
      <label>Description<textarea rows={3} value={description} onChange={(event) => setDescription(event.target.value)} /></label>
      <label>Tags (comma-separated)<input value={tags} onChange={(event) => setTags(event.target.value)} /></label>
      <label>Designer<input value={designer} onChange={(event) => setDesigner(event.target.value)} /></label>
      <label>Source URL<input inputMode="url" type="url" value={sourceUrl} onChange={(event) => setSourceUrl(event.target.value)} /></label>
      <label>License<input value={license} onChange={(event) => setLicense(event.target.value)} /></label>
      <label>Notes<textarea rows={3} value={notes} onChange={(event) => setNotes(event.target.value)} /></label>
      <div className="form-actions">
        <button className="button button-primary" disabled={!canSave || !project.metadataVersion} type="submit">{busy ? 'Saving…' : 'Save metadata'}</button>
        <button className="button button-quiet" disabled={busy} onClick={onCancel} type="button">Cancel</button>
      </div>
    </form>
  );
}

function RequestForm({ project, sourceAccess, operator }: { project: Project; sourceAccess: boolean; operator: boolean }) {
  const printFiles = project.files.filter((file) => requestableFileTypes.has(file.fileType.toLowerCase()));
  const selectableFiles = printFiles.filter((file) => file.available && file.versionId);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const options = useResource<{ revision: number; items: PrintOption[] }>(`/api/projects/${encodeURIComponent(project.id)}/print-options`);
  const settings = usePrintSettings();
  const [choice, setChoice] = useState<string | null>(null);
  const mode = choice ?? options.data?.items.find(o => o.isDefault && o.available)?.id ?? 'operator';
  const option = options.data?.items.find(o => o.id === mode && o.available);
  const needsChoice = mode !== 'operator' && mode !== 'files' && !option;
  const [intent, setIntent] = useState(defaultIntent);
  const submission = useSubmissionKey();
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
    if (needsChoice) {
      setError('Review and choose a print option before submitting.');
      return;
    }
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
      if (mode === 'files' && selected.length !== selectedIds.size) {
        setSelectedIds(new Set(selected.map(file => file.assetId)));
        setError('A selected file is no longer available. Review the remaining files before submitting.');
        return;
      }
      const body = { ...intent, projectId: project.id, ...(notes.trim() ? { notes: notes.trim() } : {}) };
      if (mode === 'operator') {
        const payload: SubmitFulfillment = { ...body, submissionKey: submission.keyFor(body) };
        await apiRequest('/api/fulfillments', { method: 'POST', body: JSON.stringify(payload) });
        setMessage('Submitted for file selection.');
      } else {
        const payload: SubmitPrintRequest = { ...body, ...(option ? { optionId: option.id, optionVersion: option.version } : { selected }) };
        const result = await apiRequest<RequestResponse>('/api/requests', {
          method: 'POST', body: JSON.stringify({ ...payload, submissionKey: submission.keyFor(payload) }),
        });
        setMessage(`Request ${result.request.id} submitted.`);
      }
      submission.clear();
      setSelectedIds(new Set());
      setIntent(defaultIntent);
      setNotes('');
    } catch (reason) {
      if (reason instanceof ApiError && reason.status === 409) {
        if (option) setChoice('');
        options.reload();
        settings.reload();
      }
      setError(`Could not submit this request: ${errorMessage(reason)}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="request-form-card" aria-labelledby="request-heading">
      <h2 id="request-heading">Request this print</h2>
        <form className="request-form" onSubmit={submit}>
          <fieldset disabled={busy}>
          <label>Print option<select aria-label="Print option" required value={needsChoice ? '' : mode} onChange={e => setChoice(e.target.value)}>
            {needsChoice && <option value="" disabled>Review and choose again</option>}
            <option value="operator">Let the operator choose</option>
            {options.data?.items.map(o => <option key={o.id} value={o.id} disabled={!o.available}>{o.name}{o.isDefault ? ' (recommended)' : ''}{!o.available ? ' — unavailable' : ''}</option>)}
            {sourceAccess && selectableFiles.length > 0 && <option value="files">Choose exact files</option>}
          </select></label>
          {options.error && <p role="alert">Could not load print options: {options.error} <button type="button" onClick={options.reload}>Retry options</button></p>}
          {option?.variantNote && <p>{option.variantNote}</p>}
          <PrintChoices value={intent} onChange={setIntent} settings={settings} />
          <label>Notes<textarea maxLength={2000} onChange={(event) => setNotes(event.target.value)} rows={2} value={notes} /></label>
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
                        {file.relativePath && file.relativePath !== file.name && <small>{file.relativePath}</small>}
                        <small>{file.fileType.toUpperCase()} · {formatSize(file.size)} · {selectable ? 'Current version' : file.available ? 'No requestable version' : 'Source unavailable'}</small>
                      </label>
                      {file.available && (
                        <div className="request-file-actions">
                          <LocalPathControl label="file" path={file.clientPath} />
                          {downloadUrl
                            ? <a className="button button-small button-outline" href={downloadUrl} download>Download</a>
                            : <span className="quiet file-no-download">Download unavailable</span>}
                        </div>
                      )}
                    </div>
                    {file.available && <FilePreview file={file} />}
                  </div>
                );
              })}
            </div>
          </details>}
          {sourceAccess && selectableFiles.length === 0 && (
            <p className="notice notice-error" role="status">No current file versions can be requested right now.</p>
          )}
          {error ? <p className="notice notice-error" role="alert">{error}</p>
            : message && <p className="notice notice-success" role="status">{message} <Link to={operator ? '/queue' : '/requests'}>Track this print</Link></p>}
          <button className="button button-primary" disabled={busy || needsChoice || !project.available || (!options.data && !options.error && choice === null)} type="submit">{busy ? 'Submitting…' : 'Submit print request'}</button>
        </form>
      {operator && <OptionEditor project={project} options={options.data?.items ?? []} revision={options.data?.revision}
        onSaved={() => { if (option) setChoice(''); options.reload(); }} />}
    </section>
  );
}

function ProjectDetail({
  projectId,
  user,
  onBack,
  onMetadataChanged,
}: {
  projectId: string;
  user: User;
  onBack: () => void;
  onMetadataChanged: () => void;
}) {
  const [project, setProject] = useState<ProjectResponse['project'] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [actionError, setActionError] = useState('');
  const [actionMessage, setActionMessage] = useState('');
  const [actionBusy, setActionBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const [conflict, setConflict] = useState(false);
  const isOperator = user.role === 'operator';

  const loadProject = useCallback(async (signal?: AbortSignal) => {
    const result = await apiRequest<ProjectResponse>(`/api/catalog/projects/${encodeURIComponent(projectId)}`, { signal });
    if (!signal?.aborted) setProject(current => current && result.project.metadataVersion !== null
      ? withProjectFiles(result.project, current, result.project) : result.project);
  }, [projectId]);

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
  }, [loadProject]);

  async function saveMetadata(metadata: MetadataPatch & { metadataVersion: string }) {
    setActionBusy(true);
    setActionError('');
    setActionMessage('');
    try {
      await apiRequest(`/api/catalog/projects/${encodeURIComponent(projectId)}`, {
        method: 'PATCH',
        body: JSON.stringify(metadata),
      });
      onMetadataChanged();
      setEditing(false);
      await loadProject();
      setActionMessage('Project metadata saved.');
    } catch (reason) {
      if (reason instanceof ApiError && reason.status === 409) {
        onMetadataChanged();
        setConflict(true);
      }
      setActionError(errorMessage(reason));
    } finally {
      setActionBusy(false);
    }
  }

  async function reloadMetadata() {
    setActionBusy(true);
    try {
      await loadProject();
      setEditing(false);
      setConflict(false);
      setActionError('');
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

  const sourceAccess = isOperator || user.canAccessSourceFiles;
  const otherFiles = project.files.filter((file) => !requestableFileTypes.has(file.fileType.toLowerCase()));
  const sourceUrl = project.sourceUrl && /^https?:\/\//i.test(project.sourceUrl) ? project.sourceUrl : undefined;

  return (
    <section className="project-detail" aria-labelledby="detail-title">
      <button className="back-link" onClick={onBack} type="button"><span aria-hidden="true">←</span> All projects</button>
      <div className="detail-heading">
        <div>
          <p className="project-category">{[project.category, project.subcategory].filter(Boolean).join(' / ') || 'Uncategorized'}</p>
          <h1 id="detail-title">{project.name}</h1>
          {project.description && <p className="detail-description">{project.description}</p>}
        </div>
        {isOperator && (
          <div className="operator-actions">
            <Link className="button button-outline" to={`/library-review?project=${project.id}`}>Review with AI</Link>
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
      {conflict && <button className="button button-outline" disabled={actionBusy} type="button" onClick={() => void reloadMetadata()}>
        Discard draft and reload metadata
      </button>}
      {editing && isOperator && (
        <MetadataEditor key={project.metadataVersion} project={project} onSave={saveMetadata} busy={actionBusy}
          conflict={conflict} onCancel={() => setEditing(false)} />
      )}
      {isOperator && <SourceDiscovery key={project.id} projectId={project.id} request={apiRequest} />}
      {isOperator && project.metadataVersion !== null && project.available && 'storageKind' in project && project.storageKind === 'managed' && (
        <ProjectFileEditor project={project} operatorId={user.id} onFilesChanged={async (signal) => {
          onMetadataChanged();
          const { project: updated } = await apiRequest<ProjectResponse>(`/api/catalog/projects/${encodeURIComponent(projectId)}`, { signal });
          if (updated.metadataVersion === null) throw new ApiError('Operator access changed. Reload the page.', 403);
          if (!signal.aborted) setProject(current => current && withProjectFiles(current, current, updated));
        }} />
      )}

      <div className="detail-layout">
        <div className="detail-main">
          <ProjectPreview key={project.id} project={project} sourceAccess={sourceAccess} />
          <RequestForm project={project} sourceAccess={sourceAccess} operator={isOperator} />
          {sourceAccess && otherFiles.length > 0 && <section className="files-section" aria-labelledby="files-heading">
            <div className="section-heading">
              <h2 id="files-heading">Other Files</h2>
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
                        {file.relativePath && file.relativePath !== file.name && <span className="file-path">{file.relativePath}</span>}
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
            {project.available && project.files.length === 0 && <p className="quiet small-note">No managed files are available. Ask an operator to inspect the import or migration.</p>}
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
  const navigate = useNavigate();
  const [user, setUser] = useState<User | null>(null);
  const [authLoading, setAuthLoading] = useState(true);
  const [authBusy, setAuthBusy] = useState(false);
  const [authError, setAuthError] = useState('');
  const [connectionError, setConnectionError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    apiRequest<{ user: User }>('/api/auth/me', { signal: controller.signal })
      .then((result) => { if (!controller.signal.aborted) setUser(result.user); })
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
  if (!user) return <LoginForm onLogin={login} busy={authBusy} error={authError || connectionError} />;
  return <HouseholdWorkspace key={user.id} user={user} logout={logout} authBusy={authBusy} authError={authError} />;
}

const views = {
  '/': 'library', '/settings': 'printers', '/settings/printers': 'printers', '/settings/materials': 'materials',
  '/settings/library': 'management', '/settings/ai': 'ai-settings', '/import-library': 'library-import', '/library-review': 'library-review',
  '/manage-library': 'management', '/imports': 'imports', '/requests': 'requests', '/queue': 'requests',
} as const;
type View = typeof views[keyof typeof views];

function WorkspacePage({ view, user }: { view: Exclude<View, 'library'>; user: User }) {
  if (view === 'requests') return <RequestsPage user={user} />;
  if (view === 'imports') return <ImportQueue user={user} />;
  if (user.role !== 'operator') {
    const reason = {
      'ai-settings': 'AI settings require operator access.',
      printers: 'Printer management requires operator access.',
      materials: 'Material management requires operator access.',
      'library-import': 'Library import requires operator access.',
      'library-review': 'Library review requires operator access.',
      management: 'Library management requires operator access.',
    }[view];
    return <main className="content-wrap"><p className="notice notice-error" role="alert">{reason}</p><Link to="/">Back to library</Link></main>;
  }
  if (view === 'library-review') return <LibraryReviewPage />;
  if (view === 'library-import') return <main className="content-wrap"><LibraryImport request={apiRequest} /></main>;
  return <SettingsPage section={view} />;
}

function HouseholdWorkspace({ user, logout, authBusy, authError }: {
  user: User; logout: () => Promise<void>; authBusy: boolean; authError: string;
}) {
  const location = useLocation();
  const navigate = useNavigate();
  const projectMatch = matchPath('/projects/:projectId', location.pathname);
  const selectedProjectId = projectMatch?.params.projectId ?? null;
  const activeView = selectedProjectId ? 'library' : Object.entries(views).find(([path]) => path === location.pathname)?.[1];
  const inSettings = activeView === 'management' || activeView === 'library-import' || location.pathname.startsWith('/settings');
  const { searchText, setSearchText, searchTerm, category, fileType, filter, clearFilters, invalidate,
    catalog, catalogLoading, catalogError, catalogEndRef, retry, hasMore, loadMore } =
    useCatalog(activeView === 'library' && !selectedProjectId);

  if (!activeView) return <Navigate to="/" replace />;

  return (
    <div className="app-shell">
      <header className="topbar">
        <Link className="brand" to="/" aria-label="Print Pantry home">
          <span className="brand-mark" aria-hidden="true">P</span>
          <span>Print Pantry</span>
        </Link>
        <nav className="topbar-nav" aria-label="Main navigation">
          <Link className={activeView === 'library' || activeView === 'library-review' ? 'nav-link active' : 'nav-link'} aria-current={selectedProjectId || activeView === 'library-review' ? 'location' : activeView === 'library' ? 'page' : undefined} to="/">Library</Link>
          <Link className={activeView === 'requests' ? 'nav-link active' : 'nav-link'} aria-current={activeView === 'requests' ? 'page' : undefined} to={user.role === 'operator' ? '/queue' : '/requests'}>{user.role === 'operator' ? 'Queue' : 'Requests'}</Link>
          <Link className={activeView === 'imports' ? 'nav-link active' : 'nav-link'} aria-current={activeView === 'imports' ? 'page' : undefined} to="/imports">Model links</Link>
          {user.role === 'operator' && <Link className={inSettings ? 'nav-link active' : 'nav-link'} aria-current={inSettings ? 'location' : undefined} to="/settings/printers">Settings</Link>}
        </nav>
        <div className="account-menu">
          <span className="user-avatar" aria-hidden="true">{user.username.slice(0, 1).toUpperCase()}</span>
          <span className="account-name">{user.username}<small>{user.role}</small></span>
          <button className="button button-quiet signout-button" disabled={authBusy} onClick={() => void logout()} type="button">Sign out</button>
        </div>
      </header>

      {authError && <div className="global-notice notice-error" role="alert">{authError}</div>}
      {catalogError && <div className="global-notice notice-error" role="alert">Catalog service unavailable.</div>}

      {activeView !== 'library'
        ? <WorkspacePage view={activeView} user={user} />
        : selectedProjectId
        ? <main className="content-wrap">
          <ProjectDetail
            key={selectedProjectId}
            projectId={selectedProjectId}
            user={user}
            onBack={() => navigate('/')}
            onMetadataChanged={invalidate}
          />
        </main>
        : <main className="content-wrap" id="projects">
          <section className="catalog-section" aria-labelledby="catalog-heading">
            <div className="catalog-title-row">
              <div>
                <h1 id="catalog-heading">Browse projects</h1>
              </div>
              <div className="catalog-actions">
                {user.role === 'operator' && <Link className="button button-outline" to="/library-review">Review names</Link>}
                <Link className="button button-primary" to="/imports#add">{user.role === 'operator' ? 'Add to library' : 'Request from a link'}</Link>
              </div>
            </div>

            <form className="filter-bar" onSubmit={(event) => { event.preventDefault(); filter({ searchTerm: searchText.trim() }); }}>
              <label className="search-field">
                <span aria-hidden="true" className="search-icon">⌕</span>
                <input
                  aria-label="Search projects"
                  placeholder="Search projects, files, and tags…"
                  value={searchText}
                  onChange={(event) => setSearchText(event.target.value)}
                />
                {searchText && <button aria-label="Clear search text" className="clear-search" onClick={() => filter({ searchTerm: '' })} type="button">×</button>}
              </label>
              <label className="filter-select">
                <span className="sr-only">Filter by category</span>
                <select aria-label="Filter by category" onChange={(event) => filter({ category: event.target.value })} value={category}>
                  <option value="">All categories</option>
                  {(catalog?.categories || []).map((item) => <option key={item} value={item}>{item}</option>)}
                </select>
              </label>
              <label className="filter-select">
                <span className="sr-only">Filter by file type</span>
                <select aria-label="Filter by file type" onChange={(event) => filter({ fileType: event.target.value })} value={fileType}>
                  <option value="">All file types</option>
                  {(catalog?.fileTypes || []).map((item) => <option key={item} value={item}>{item.toUpperCase()}</option>)}
                </select>
              </label>
              <button className="button button-primary search-button" type="submit">Search</button>
            </form>

            <div className="result-line">
              <span>{catalog ? `${catalog.total} ${catalog.total === 1 ? 'project' : 'projects'}` : 'Projects'}</span>
              {(searchTerm || category || fileType) && (
                <button className="text-button" onClick={clearFilters} type="button">
                  Clear filters
                </button>
              )}
            </div>

            {catalogError && (
              <div className="catalog-state state-error" role="alert">
                <span className="state-illustration" aria-hidden="true">!</span>
                <h3>We couldn’t reach the library</h3>
                <p>{catalogError}</p>
                <button className="button button-outline" onClick={retry} type="button">Try again</button>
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
                {(searchTerm || category || fileType) && <button className="button button-outline" onClick={clearFilters} type="button">Clear filters</button>}
              </div>
            )}
            {!catalogError && catalog && catalog.items.length > 0 && (
              <>
                <div className="project-grid">
                  {catalog.items.map((project, index) => (
                    <ProjectCard key={project.id} project={project} index={index} onOpen={() => navigate(`/projects/${project.id}`)}
                      onTag={tag => filter({ searchTerm: tag })} />
                  ))}
                </div>
                <div className="catalog-load-more" ref={catalogEndRef}>
                  {catalogLoading
                    ? <><span className="spinner" /><span role="status">Loading more projects…</span></>
                    : hasMore
                    ? <button className="button button-outline" onClick={loadMore} type="button">Load more</button>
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
