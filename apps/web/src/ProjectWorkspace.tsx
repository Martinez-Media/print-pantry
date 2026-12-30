import { useEffect, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { isReservedProjectPath, type CatalogProjectDetail, type ProjectWorkspaceStatus } from '@print-pantry/contracts';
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
  pendingSnapshot?: boolean;
  direct?: boolean;
  active?: boolean;
  onEditsChanged: () => void;
  onAccessLost?: () => void;
};
type Folder = NonNullable<ProjectWorkspaceStatus['folder']>;
type Action = 'enable' | 'reset' | 'disconnect' | 'copy' | 'copy-files' | 'refresh' | 'save';

function MacPath({ label, path }: { label: string; path: string }) {
  const [message, setMessage] = useState('');
  async function copy() {
    try {
      await navigator.clipboard.writeText(path);
      setMessage('Path copied.');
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

function FilePicker({ project, setup, blocked, canCopy, submit }: {
  project: Props['project']; setup: 'enable' | 'reset' | null; blocked: boolean; canCopy: boolean;
  submit: (action: Action, body: object) => void;
}) {
  const files = project.files.filter(file => file.available && file.versionId && !isReservedProjectPath(file.relativePath ?? file.name));
  const studio = files.filter(file => /^\.(stl|3mf)$/i.test(file.extension));
  const large = files.length > 50 || files.reduce((sum, file) => sum + file.size, 0) > 100 * 1024 ** 2;
  const [selected, setSelected] = useState('');
  const [picked, setPicked] = useState<string[]>([]);
  const fallback = !files.length ? 'empty' : large ? 'custom' : files.length > 1 ? 'all' : files[0].id;
  const choice = ['all', 'custom', 'studio', 'empty'].includes(selected) || files.some(file => file.id === selected) ? selected : fallback;
  const selection = choice === 'studio' ? studio : choice === 'all' ? files :
    files.filter(file => choice === 'custom' ? picked.includes(file.id) : file.id === choice);
  const total = selection.reduce((sum, file) => sum + file.size, 0);
  const tooLarge = selection.length > 50 || total > 1024 ** 3 || selection.some(file => file.size > 256 * 1024 ** 2);
  const sources = selection.map(file => ({ assetId: file.id, versionId: file.versionId }));
  const download = selection.length === 1 && safeSameOriginUrl(selection[0].downloadUrl);
  if (!files.length && !setup) return null;
  return <>
    {setup && large && <p>Large project. Choose the files you need now, including dependencies. You can copy more later.</p>}
    <div className="workspace-source">
      {files.length > 0 && <label>Files to copy
        <select value={choice} disabled={blocked} onChange={event => setSelected(event.target.value)}>
          {files.length > 1 && <option value="all">All project files ({files.length})</option>}
          <option value="custom">Choose files</option>
          {studio.length > 0 && studio.length < files.length && <option value="studio">STL and 3MF only ({studio.length})</option>}
          {files.map(file => <option key={file.id} value={file.id}>{file.relativePath ?? file.name}</option>)}
          {setup && <option value="empty">Empty folder</option>}
        </select>
      </label>}
      {choice === 'custom' && <div className="workspace-picker" role="group" aria-label="Project files">
        {files.map(file => <label className="workspace-choice" key={file.id}>
          <input type="checkbox" disabled={blocked || file.size > 256 * 1024 ** 2} checked={picked.includes(file.id)}
            onChange={event => setPicked(event.target.checked ? [...picked, file.id] : picked.filter(id => id !== file.id))} />
          <span>{file.relativePath ?? file.name} · <LibraryFileSize value={String(file.size)} />
            {file.size > 256 * 1024 ** 2 && ' (over 256 MiB)'}</span>
        </label>)}
      </div>}
      {setup ? <button type="button" className="button button-primary" disabled={blocked || tooLarge || (!sources.length && choice !== 'empty')}
        onClick={() => submit(setup, { layout: 'tree', ...(sources.length && { sources }) })}>
        {setup === 'reset' ? 'Confirm reset' : 'Create workspace'}
      </button> : canCopy && sources.length > 0 && <button type="button" className="button button-outline" disabled={blocked || tooLarge}
        onClick={() => sources.length === 1 ? submit('copy', sources[0]) : submit('copy-files', { sources })}>
        {sources.length === 1 ? 'Copy to folder' : 'Copy missing files'}
      </button>}
      {!setup && download && <a className="button button-outline" href={download} download>Download original</a>}
      {selection.length > 0 && <small>{selection.length} selected · <LibraryFileSize value={String(total)} /></small>}
    </div>
    {tooLarge && <p role="alert">Choose fewer files. Maximum 50 files, 256 MiB each and 1 GiB per copy.</p>}
  </>;
}

function Changes({ folder, blocked, pending, submit }: {
  folder: Folder; blocked: boolean; pending?: boolean; submit: (action: Action, body: object) => void;
}) {
  const [names, setNames] = useState<string[]>([]);
  const changes = folder.files.filter(file => file.change || file.error);
  if (!changes.length) return <p role="status">No changes at last refresh.</p>;
  return <div className="workspace-review">
    <h3>Working changes</h3>
    <ul>{changes.map(file => <li key={file.name}>
      <label className="workspace-choice">
        <input type="checkbox" aria-label={`${file.change ?? 'Unavailable'} ${file.path}`} checked={names.includes(file.name)} disabled={blocked || pending || !!file.error}
          onChange={event => setNames(event.target.checked ? [...names, file.name] : names.filter(name => name !== file.name))} />
        <span>{file.change && <strong>{file.change} </strong>}{file.path}
          {file.path !== file.name && ` (from ${file.name})`}</span>
      </label>
      {file.error && <span role="alert">{file.error}</span>}
    </li>)}</ul>
    {pending ? <p>Publish or discard the private snapshot below before saving another.</p>
      : <button type="button" className="button button-primary" disabled={blocked || !names.length}
        onClick={() => submit('save', { reviewId: folder.reviewId, names })}>Save selected as draft ({names.length})</button>}
  </div>;
}

export function ProjectWorkspace(props: Props) {
  return <WorkingFolder key={`${props.project.id}:${props.operatorId}`} {...props} />;
}

function WorkingFolder({ project, operatorId, revision, editorBusy, pendingSnapshot, direct, active: visible = true, onEditsChanged, onAccessLost }: Props) {
  const base = `/api/catalog/projects/${encodeURIComponent(project.id)}/workspace`;
  const [status, setStatus] = useState<ProjectWorkspaceStatus>();
  const { busy, run } = useImportOperation(undefined, operatorId);
  const [error, setError] = useState('');
  const [loadError, setLoadError] = useState('');
  const [message, setMessage] = useState('');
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
    if (reason instanceof ApiError && ([401, 403].includes(reason.status) || reason.code === 'account_changed')) {
      setStatus(undefined);
      setMessage('');
      setAccessLost(true);
      setLoadError('Operator access changed. Reload the page.');
    } else notify(errorMessage(reason));
  }
  useEffect(() => {
    if (!status?.folder || editorBusy || status.revision <= revision || status === observed.current) return;
    observed.current = status;
    onEditsChanged();
  }, [editorBusy, onEditsChanged, revision, status]);

  useEffect(() => {
    if (!visible || accessLost) return;
    const controller = new AbortController();
    active.current = controller;
    apiRequest<ProjectWorkspaceStatus>(base, {
      signal: controller.signal, headers: { 'X-Expected-Operator': operatorId },
    }).then(next => {
      if (controller.signal.aborted) return;
      setStatus(next);
      setLoadError('');
    }).catch(reason => {
      if (!controller.signal.aborted) failed(reason, setLoadError);
    });
    return () => controller.abort();
  }, [base, retry, operatorId, accessLost, visible, revision]);

  const folder = status?.folder;
  const confirm = decision && decision.id === folder?.id && decision.revision === revision ? decision.action : undefined;
  const setup = !folder ? 'enable' : confirm === 'reset' ? 'reset' : null;
  const folderPath = folder?.owner && !folder.error && status?.configured
    ? mount.path && folder.relativePath ? `${mount.path}/${folder.relativePath}` : folder.clientPath : null;
  function submit(action: Action, body: object = {}) {
    active.current?.abort();
    setMessage('');
    setError('');
    void run(signal => apiRequest<ProjectWorkspaceStatus>(`${base}/${action}`, {
      method: 'POST', signal, headers: { 'X-Expected-Operator': operatorId },
      body: JSON.stringify({ expectedRevision: revision, folderId: folder?.id, ...body }),
    }), next => {
      setStatus(next);
      setDecision(undefined);
      setMessage({
        enable: 'Workspace created.', reset: 'Workspace reset. The old folder was kept.',
        copy: 'File copied.', 'copy-files': `Copied ${next.copied} missing files. Existing files were kept.`,
        refresh: '', save: '',
        disconnect: 'Workspace disconnected. Files and drafts were kept.',
      }[action]);
    }, reason => {
      setDecision(undefined);
      failed(reason, setError);
      setRetry(value => value + 1);
    });
  }

  const blocked = busy || !!editorBusy;
  if (!loadError && !status) return <p role="status">Loading workspace…</p>;
  if (!loadError && !status?.configured && !folder) return direct
    ? <p>Workspace storage isn’t enabled on this server. You can still upload a private draft below.</p> : null;
  return <section className="project-workspace" aria-label="Working folder">
    {!direct && <h3>Working folder</h3>}
    {loadError && <p role="alert" className="notice notice-error">{loadError}{' '}
      {!accessLost && <button type="button" className="button button-small button-outline" onClick={() => setRetry(n => n + 1)}>Retry</button>}</p>}
    {!loadError && status && <>
      {mount.error && <p role="alert">{mount.error}</p>}
      {!folder && <p>Edit a separate copy, then refresh changes when you’re ready. Project subfolders are preserved.</p>}
      {confirm && <div role="alert" className="notice notice-error">
        <strong>{confirm === 'reset' ? 'Start over in a new folder?' : 'Disconnect this folder?'}</strong>
        <p>The old folder and all drafts will be kept. Unsaved changes won’t carry over.
          {confirm === 'reset' && ' Close your editor and reopen files from the new path.'}</p>
        {folderPath && <p>Old folder: {folderPath}</p>}
      </div>}
      {folder && !confirm && <>
        {!status.configured && <p role="alert">Workspace storage is off on this server.</p>}
        {folder.error && <p role="alert" className="notice notice-error">{folder.error}</p>}
        {status.configured && !folder.owner && <p>Only the operator who created this workspace can refresh or save changes.</p>}
        {status.configured && folder.owner && <>
          <div className="workspace-actions">
            <button className="button button-primary" type="button" disabled={blocked} onClick={() => submit('refresh')}>
              <RefreshCw size={16} aria-hidden />Refresh changes
            </button>
            <span>{folder.checkedAt ? `Last refreshed ${new Date(folder.checkedAt).toLocaleString()}` : 'Changes are checked on demand.'}</span>
          </div>
          {folder.reviewId && <Changes key={folder.reviewId} folder={folder} blocked={blocked} pending={pendingSnapshot} submit={submit} />}
          {!folderPath && !folder.error && <p role="alert">No Mac mount is configured. Set your workspace path in Settings → Library.</p>}
          {folderPath && <>
            <div className="workspace-heading">
              <strong>Working folder</strong>
              <a href="/settings/library#workspace-mount">Change mount path</a>
            </div>
            <MacPath key={folderPath} label="working folder" path={folderPath} />
            <p>On Mac, press Shift+Command+G in the Open dialog and paste the path.</p>
          </>}
          {folder.layout === 'flat' && <p>This older workspace is flat. Reset to use project subfolders.</p>}
        </>}
      </>}
      {busy && <p role="status">Updating workspace…</p>}
      {message && <p role="status">{message}</p>}
      {error && error !== folder?.error && <p role="alert">{error}</p>}
      {status.configured && (!folder || folder.owner) && confirm !== 'disconnect' &&
        <FilePicker key={setup ?? folder?.id} project={project} setup={setup} blocked={blocked} canCopy={!!folderPath} submit={submit} />}
      {confirm ? <div className="workspace-actions">
        {confirm === 'disconnect' && <button type="button" className="button button-outline" disabled={blocked}
          onClick={() => submit('disconnect')}>Confirm disconnect</button>}
        <button type="button" className="button button-quiet" disabled={blocked} onClick={() => setDecision(undefined)}>Cancel</button>
      </div> : folder && <>
        {folderPath && folder.files.length > 0 && <ul>{folder.files.filter(file =>
          !file.error && file.change !== 'removed' && (mount.path || file.clientPath)).map(file => <li key={file.name}>
          <strong>{file.name}</strong>
          <MacPath key={folderPath} label={file.name} path={`${folderPath}/${file.name}`} />
        </li>)}</ul>}
        <div className="workspace-actions">
          {status.configured && folder.owner && <button className="button button-small button-quiet" type="button" disabled={blocked}
            onClick={() => setDecision({ action: 'reset', id: folder.id, revision })}>Reset workspace</button>}
          <button className="button button-small button-quiet" type="button" disabled={blocked}
            onClick={() => setDecision({ action: 'disconnect', id: folder.id, revision })}>Disconnect and keep files</button>
        </div>
      </>}
    </>}
  </section>;
}
