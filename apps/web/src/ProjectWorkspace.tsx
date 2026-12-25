import { useEffect, useRef, useState } from 'react';
import type { CatalogProjectDetail, ProjectWorkspaceStatus } from '@print-pantry/contracts';
import { ApiError, apiRequest, errorMessage, safeSameOriginUrl } from './api.js';
import { useImportOperation } from './useImportOperation.js';
import './project-workspace.css';

type Props = {
  project: Pick<CatalogProjectDetail, 'id' | 'files'>;
  operatorId: string;
  revision: number;
  editorBusy?: boolean;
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

function WorkingFolder({ project, operatorId, revision, editorBusy, onEditsChanged, onAccessLost }: Props) {
  const base = `/api/catalog/projects/${encodeURIComponent(project.id)}/workspace`;
  const [status, setStatus] = useState<ProjectWorkspaceStatus>();
  const { busy, run } = useImportOperation(undefined, operatorId);
  const [progress, setProgress] = useState('');
  const [error, setError] = useState('');
  const [loadError, setLoadError] = useState('');
  const [message, setMessage] = useState('');
  const [selected, setSelected] = useState('');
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
    if (!busy && !accessLost) void load();
    return () => { window.clearTimeout(timer); active.current?.abort(); };
  }, [base, busy, retry, operatorId, accessLost]);

  const files = project.files.filter(file => file.available && file.versionId && /\.(stl|3mf)$/i.test(file.name));
  const source = files.find(file => file.id === selected) ?? files[0];
  const download = safeSameOriginUrl(source?.downloadUrl);
  const folder = status?.folder;
  function submit(action: 'enable' | 'copy' | 'refresh' | 'disconnect') {
    active.current?.abort();
    setProgress(action);
    setMessage('');
    setError('');
    void run(signal => apiRequest<ProjectWorkspaceStatus>(`${base}/${action}`, {
      method: 'POST', signal, headers: { 'X-Expected-Operator': operatorId },
      body: JSON.stringify({ expectedRevision: revision, folderId: folder?.id,
        ...(action === 'copy' && { assetId: source.id, versionId: source.versionId }) }),
    }), next => {
      setStatus(next);
      setMessage({
        enable: 'Working folder enabled.',
        copy: `Copied ${source?.name}. The original is unchanged. Copy the new file’s path to open it in Studio.`,
        refresh: next.folder?.files.some(file => file.pending) ? 'Waiting for saves to finish. Checks continue automatically.' : 'Folder checked.',
        disconnect: 'Checks stopped. Files and drafts were kept.',
      }[action]);
    }, reason => failed(reason, setError));
  }

  const blocked = busy || editorBusy;
  if (!loadError && (!status || (!status.configured && !folder))) return null;
  return <section className="project-workspace" aria-label="Bambu Studio working folder">
    <h4>Bambu Studio working folder</h4>
    {loadError && <p role="alert" className="notice notice-error">{loadError}{' '}
      {!accessLost && <button type="button" className="button button-small button-outline" onClick={() => setRetry(n => n + 1)}>Retry</button>}</p>}
    {!loadError && status && <>
      {!folder ? <>
        <p>Edit a copy in Bambu Studio. Saves to this folder create private STL or 3MF drafts. Publish a draft to make it available for print requests.</p>
        <button className="button button-small button-outline" type="button" disabled={blocked} onClick={() => submit('enable')}>
          {busy && progress === 'enable' ? 'Enabling...' : 'Enable working folder'}
        </button>
      </> : <>
        {!status.configured && <p role="alert">Folder checks are off on this server. Download a file and upload your edits instead.</p>}
        {folder.error && <p role="alert" className="notice notice-error">{folder.error}</p>}
        {status.configured && !folder.owner && <p>Another operator enabled this folder. Saves create private drafts under their account.</p>}
        {status.configured && folder.owner && <>
          {!folder.clientPath && !folder.error && <p>No Mac mount is configured. Download the file and upload your edits instead.</p>}
          {source && <div className="workspace-source">
            <label>Starting file
              <select value={source.id} disabled={busy} onChange={event => setSelected(event.target.value)}>
                {files.map(file => <option key={file.id} value={file.id}>{file.relativePath ?? file.name}</option>)}
              </select>
            </label>
            {folder.clientPath && <button type="button" className="button button-small button-outline" disabled={blocked} onClick={() => submit('copy')}>
              {busy && progress === 'copy' ? 'Copying...' : 'Copy to folder'}
            </button>}
            {download && <a className="button button-small button-quiet" href={download} download>Download original</a>}
          </div>}
          {folder.clientPath && <>
            <p>Copy path only copies the address. It doesn’t launch Studio. On your Mac, choose File &gt; Open in Bambu Studio, press Shift+Command+G and paste the path. Save here to create a private draft.</p>
            <strong>Working folder</strong>
            <MacPath key={folder.clientPath} label="working folder" path={folder.clientPath} />
          </>}
          {folder.files.length > 0 && <ul>{folder.files.map(file => <li key={file.name}>
            <strong>{file.name}</strong>
            {file.error ? <span role="alert">{file.error}</span> : file.pending ? <span>Waiting for a stable save</span>
              : file.clientPath && <MacPath key={file.clientPath} label={file.name} path={file.clientPath} />}
          </li>)}</ul>}
          <p>{folder.checkedAt ? `Last check: ${new Date(folder.checkedAt).toLocaleString()}.` : 'First check pending.'} Saves need two checks at least 10 seconds apart.</p>
        </>}
        <div className="workspace-actions">
          {status.configured && folder.owner && <button className="button button-small button-outline" type="button" disabled={blocked} onClick={() => submit('refresh')}>
            {busy && progress === 'refresh' ? 'Checking...' : 'Check folder now'}
          </button>}
          <button className="button button-small button-quiet" type="button" disabled={blocked} onClick={() => submit('disconnect')}>Disconnect and keep files</button>
        </div>
      </>}
    </>}
    {error && <p role="alert" className="notice notice-error">{error}</p>}
    {message && <p role="status">{message}</p>}
  </section>;
}
