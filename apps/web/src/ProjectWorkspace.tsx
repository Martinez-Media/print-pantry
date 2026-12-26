import { useEffect, useRef, useState } from 'react';
import type { CatalogProjectDetail, ProjectWorkspaceStatus } from '@print-pantry/contracts';
import { ApiError, apiRequest, errorMessage, safeSameOriginUrl } from './api.js';
import { useImportOperation } from './useImportOperation.js';
import { readWorkspaceMount } from './WorkspaceMount.js';
import { LibraryFileSize } from './LibraryFileSize.js';
import './project-workspace.css';

type Props = {
  project: Pick<CatalogProjectDetail, 'id' | 'files'>;
  operatorId: string;
  revision: number;
  editorBusy?: boolean;
  direct?: boolean;
  active?: boolean;
  onEditsChanged: () => void;
  onAccessLost?: () => void;
};

function MacPath({ label, path }: { label: string; path: string }) {
  const [message, setMessage] = useState('');
  async function copy() {
    try {
      await navigator.clipboard.writeText(path);
      setMessage('Path copied. Paste it in Bambu Studio’s Open dialog.');
    } catch {
      setMessage('Clipboard unavailable. Select the path and copy it manually.');
    }
  }
  return <div className="workspace-path">
    <input aria-label={`${label} path`} readOnly value={path} onFocus={event => event.currentTarget.select()} />
    <button type="button" className="button button-small button-outline" aria-label={`Copy ${label} path`} onClick={copy}>Copy path</button>
    {message && <span role="status">{message}</span>}
  </div>;
}

export function ProjectWorkspace(props: Props) {
  return <WorkingFolder key={`${props.project.id}:${props.operatorId}`} {...props} />;
}

function WorkingFolder({ project, operatorId, revision, editorBusy, direct, active: visible = true, onEditsChanged, onAccessLost }: Props) {
  const base = `/api/catalog/projects/${encodeURIComponent(project.id)}/workspace`;
  const [status, setStatus] = useState<ProjectWorkspaceStatus>();
  const { busy, run } = useImportOperation(undefined, operatorId);
  const [progress, setProgress] = useState('');
  const [error, setError] = useState('');
  const [loadError, setLoadError] = useState('');
  const [message, setMessage] = useState('');
  const [selected, setSelected] = useState('');
  const [layout, setLayout] = useState<'flat' | 'tree'>('flat');
  const [decision, setDecision] = useState<{ action: 'reset' | 'disconnect'; id: string; revision: number }>();
  const [mount] = useState(() => readWorkspaceMount(operatorId));
  const [retry, setRetry] = useState(0);
  const active = useRef<AbortController | null>(null);
  const observed = useRef<ProjectWorkspaceStatus | undefined>(undefined);
  const [accessLost, setAccessLost] = useState(false);
  useEffect(() => {
    if (accessLost && !editorBusy) onAccessLost?.();
  }, [accessLost, editorBusy, onAccessLost]);
  function failed(reason: unknown, notify: (message: string) => void) {
    if (reason instanceof ApiError && (reason.status === 403 || reason.code === 'account_changed')) {
      setStatus(undefined);
      setMessage('');
      setAccessLost(true);
      setLoadError('Operator access changed. Reload the page.');
    } else notify(errorMessage(reason));
  }
  useEffect(() => {
    // Retry on the next poll, not every render, if the edit history request failed.
    if (!status?.folder || editorBusy || status.revision <= revision || status === observed.current) return;
    observed.current = status;
    onEditsChanged();
  }, [editorBusy, onEditsChanged, revision, status]);

  useEffect(() => {
    let timer: number;
    async function load() {
      const controller = new AbortController();
      active.current = controller;
      try {
        const next = await apiRequest<ProjectWorkspaceStatus>(base, {
          signal: controller.signal, headers: { 'X-Expected-Operator': operatorId },
        });
        if (controller.signal.aborted) return;
        setStatus(next);
        setLoadError('');
        if (next.configured && next.folder) timer = window.setTimeout(load, 15_000);
      } catch (reason) {
        if (!controller.signal.aborted) failed(reason, setLoadError);
      }
    }
    if (visible && !busy && !accessLost) void load();
    return () => { window.clearTimeout(timer); active.current?.abort(); };
  }, [base, busy, retry, operatorId, accessLost, visible]);

  const files = project.files.filter(file => file.available && file.versionId && ['mesh', 'source'].includes(file.fileType));
  const studio = files.filter(file => /^\.(stl|3mf)$/i.test(file.extension));
  const folder = status?.folder;
  const confirm = decision && decision.id === folder?.id && decision.revision === revision ? decision.action : undefined;
  const setup = !folder || confirm === 'reset';
  const choice = selected && (setup || selected !== 'empty') ? selected : files.length > 1 ? 'all' : files[0]?.id;
  const selection = choice === 'studio' ? studio : choice === 'all' ? files : files.filter(file => file.id === choice);
  const source = selection[0];
  const download = safeSameOriginUrl(source?.downloadUrl);
  const total = selection.reduce((sum, file) => sum + file.size, 0);
  const tooLarge = selection.length > 50 || total > 1024 ** 3 || selection.some(file => file.size > 256 * 1024 ** 2);
  const folderPath = folder?.owner && !folder.error && status?.configured
    ? mount.path && folder.relativePath ? `${mount.path}/${folder.relativePath}` : folder.clientPath : null;
  function submit(action: 'enable' | 'copy' | 'copy-files' | 'refresh' | 'disconnect' | 'reset') {
    active.current?.abort();
    setProgress(action);
    setMessage('');
    setError('');
    void run(signal => apiRequest<ProjectWorkspaceStatus>(`${base}/${action}`, {
      method: 'POST', signal, headers: { 'X-Expected-Operator': operatorId },
      body: JSON.stringify({ expectedRevision: revision, folderId: folder?.id,
        ...((action === 'enable' || action === 'reset') && { layout }),
        ...((action === 'enable' || action === 'reset' || action === 'copy-files') && selection.length > 0 && {
          sources: selection.map(file => ({ assetId: file.id, versionId: file.versionId })),
        }),
        ...(action === 'copy' && { assetId: source.id, versionId: source.versionId }) }),
    }), next => {
      setStatus(next);
      setDecision(undefined);
      const copied = next.copied ?? 0;
      const summary = selection.length === 1 && copied === 1 ? `Copied ${source.name}.`
        : `Copied ${copied} of ${selection.length} files.${copied < selection.length ? ' Existing files were kept.' : ''}`;
      setMessage({
        enable: selection.length ? summary : 'Workspace created.',
        reset: `Workspace reset. The old folder was kept.${selection.length ? ` ${summary}` : ''}`,
        copy: `Copied ${source?.name}.`,
        'copy-files': summary,
        refresh: next.folder?.files.some(file => file.pending) ? 'Waiting for saves to finish. Checks continue automatically.' : 'Folder checked.',
        disconnect: 'Checks stopped. Files and drafts were kept.',
      }[action]);
    }, reason => {
      setDecision(undefined);
      failed(reason, message => setError(action === 'copy-files' ? `${message} Check the folder before retrying. Existing files are never replaced.` : message));
    });
  }

  const blocked = busy || editorBusy;
  if (!loadError && !status) return <p role="status">Checking workspace…</p>;
  if (!loadError && !status?.configured && !folder) return direct
    ? <p>Workspace storage isn’t enabled on this server. You can still upload a private draft below.</p> : null;
  return <section className="project-workspace" aria-label="Bambu Studio working folder">
    {!direct && <h3>Working folder</h3>}
    {loadError && <p role="alert" className="notice notice-error">{loadError}{' '}
      {!accessLost && <button type="button" className="button button-small button-outline" onClick={() => setRetry(n => n + 1)}>Retry</button>}</p>}
    {!loadError && status && <>
      {mount.error && <p role="alert">{mount.error}</p>}
      {!folder && <p>Edit copies without changing the library. Only STL and 3MF saves become private drafts.</p>}
      {confirm && <div role="alert" className="notice notice-error">
        <strong>{confirm === 'reset' ? 'Start over in a new folder?' : 'Stop checking this folder?'}</strong>
        <p>The old folder and all drafts will be kept. Pending saves and future changes there won’t be imported.
          {confirm === 'reset' && ' Close your editor and reopen files from the new path.'}</p>
        {folderPath && <p>Old folder: {folderPath}</p>}
      </div>}
      {status.configured && (!folder || folder.owner) && confirm !== 'disconnect' && <div className="workspace-source">
        {files.length > 0 && <label>Files to copy
          <select value={choice} disabled={busy} onChange={event => setSelected(event.target.value)}>
            {files.length > 1 && <option value="all">All 3D files ({files.length})</option>}
            {studio.length > 0 && studio.length < files.length && <option value="studio">STL and 3MF only ({studio.length})</option>}
            {files.map(file => <option key={file.id} value={file.id}>{file.relativePath ?? file.name}</option>)}
            {setup && <option value="empty">Empty folder</option>}
          </select>
        </label>}
        {setup && <label>Layout
          <select value={layout} disabled={busy} onChange={event => setLayout(event.target.value === 'tree' ? 'tree' : 'flat')}>
            <option value="flat">One folder</option>
            <option value="tree">Keep project subfolders</option>
          </select>
        </label>}
        {setup ? <button type="button" className="button button-primary" disabled={blocked || tooLarge}
          onClick={() => submit(folder ? 'reset' : 'enable')}>
          {busy ? 'Preparing…' : folder ? 'Confirm reset' : 'Create workspace'}
        </button> : folderPath && selection.length > 0 && <button type="button" className="button button-outline"
          disabled={blocked || tooLarge} onClick={() => submit(selection.length > 1 ? 'copy-files' : 'copy')}>
          {busy && progress.startsWith('copy') ? 'Copying…' : selection.length > 1 ? 'Copy missing files' : 'Copy to folder'}
        </button>}
        {!setup && selection.length === 1 && download && <a className="button button-small button-quiet" href={download} download>Download original</a>}
        {selection.length > 0 && <small><LibraryFileSize value={String(total)} /></small>}
      </div>}
      {tooLarge && confirm !== 'disconnect' && <p role="alert">Choose fewer files. Maximum 50 models, 256 MiB each and 1 GiB per copy.</p>}
      {confirm && <div className="workspace-actions">
        {confirm === 'disconnect' && <button type="button" className="button button-outline" disabled={blocked}
          onClick={() => submit('disconnect')}>Confirm disconnect</button>}
        <button type="button" className="button button-quiet" disabled={blocked} onClick={() => setDecision(undefined)}>Cancel</button>
      </div>}
      {folder && !confirm && <>
        {!status.configured && <p role="alert">Folder checks are off on this server. Download a file and upload your edits instead.</p>}
        {folder.error && <p role="alert" className="notice notice-error">{folder.error}</p>}
        {status.configured && !folder.owner && <p>Another operator enabled this folder. Saves create private drafts under their account.</p>}
        {status.configured && folder.owner && <>
          {!folderPath && !folder.error && <p>No Mac mount is configured. Set your workspace path in Settings → Library.</p>}
          {folderPath && <>
            <div className="workspace-heading">
              <strong>Working folder · {folder.layout === 'tree' ? 'Project subfolders' : 'One folder'}</strong>
              <a href="/settings/library#workspace-mount">Change mount path</a>
            </div>
            <MacPath key={folderPath} label="working folder" path={folderPath} />
            <p>In Bambu Studio, choose File → Open, press Shift+Command+G and paste the path.</p>
          </>}
          <p>{folder.checkedAt && `Last check: ${new Date(folder.checkedAt).toLocaleTimeString()}. `}Only STL and 3MF saves become drafts, after two checks at least 10 seconds apart.</p>
        </>}
        <div className="workspace-actions">
          {status.configured && folder.owner && <button className="button button-small button-outline" type="button" disabled={blocked} onClick={() => submit('refresh')}>
            {busy && progress === 'refresh' ? 'Checking...' : 'Check folder now'}
          </button>}
          {status.configured && folder.owner && <button className="button button-small button-quiet" type="button" disabled={blocked}
            onClick={() => { setLayout(folder.layout); setDecision({ action: 'reset', id: folder.id, revision }); }}>Reset workspace</button>}
          <button className="button button-small button-quiet" type="button" disabled={blocked}
            onClick={() => setDecision({ action: 'disconnect', id: folder.id, revision })}>Disconnect and keep files</button>
        </div>
        {status.configured && folder.owner && folder.files.length > 0 && <ul>{folder.files.map(file => <li key={file.name}>
          <strong>{file.name}</strong>
          {file.error ? <span role="alert">{file.error}</span> : file.pending ? <span>Waiting for a stable save</span>
            : folderPath && <MacPath key={folderPath} label={file.name} path={`${folderPath}/${file.name}`} />}
        </li>)}</ul>}
      </>}
    </>}
    {error && <p role="alert" className="notice notice-error">{error}</p>}
    {message && <p role="status">{message}</p>}
  </section>;
}
