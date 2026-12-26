import { useEffect, useEffectEvent, useRef, useState } from 'react';
import type { CatalogProjectDetail, ProjectEdit, ProjectEdits, ProjectSnapshot } from '@print-pantry/contracts';
import { ApiError, apiRequest, errorMessage, safeSameOriginUrl } from './api.js';
import { LibraryFileSize } from './LibraryFileSize.js';
import { ProjectWorkspace } from './ProjectWorkspace.js';
import { useImportOperation } from './useImportOperation.js';
import { useSubmissionKey } from './useSubmissionKey.js';
import './project-file-editor.css';

type Props = {
  project: CatalogProjectDetail;
  operatorId: string;
  workspaceOpen?: boolean;
  onFilesChanged: (signal: AbortSignal) => Promise<void>;
};
type Decision = { edit: ProjectEdit | ProjectSnapshot; action: 'publish' | 'discard' };

export function ProjectFileEditor(props: Props) {
  return <Editor key={`${props.operatorId}:${props.project.id}`} {...props} />;
}

function Editor({ project, operatorId, onFilesChanged, workspaceOpen }: Props) {
  const base = `/api/catalog/projects/${encodeURIComponent(project.id)}/edits`;
  const [open, setOpen] = useState(false);
  const [edits, setEdits] = useState<ProjectEdits>();
  const [decision, setDecision] = useState<Decision>();
  const [file, setFile] = useState<File>();
  const input = useRef<HTMLInputElement>(null);
  const upload = useSubmissionKey();
  const { busy, run } = useImportOperation(undefined, operatorId);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const drafts = edits?.edits.filter(edit => !edit.publishedAt) ?? [];
  const published = edits?.edits.filter(edit => edit.publishedAt) ?? [];
  const snapshots = edits?.snapshots ?? [];
  const pending = snapshots.find(snapshot => !snapshot.publishedAt);

  function accessLost(message: string) {
    clearFile();
    setEdits(undefined);
    setDecision(undefined);
    setMessage('');
    setError(message);
  }

  function update(action: 'refresh' | 'upload' | Decision['action'], request: (signal: AbortSignal) => Promise<ProjectEdits>, success = '') {
    setError('');
    setMessage('');
    setDecision(undefined);
    void run(async signal => {
      const next = await request(signal);
      signal.throwIfAborted();
      const known = new Set(project.files.map(item => item.id));
      if (next.snapshots?.some(snapshot => snapshot.publishedAt) || next.edits.some(edit => edit.assetId && !known.has(edit.assetId))) {
        try { await onFilesChanged(signal); }
        catch (reason) {
          if (reason instanceof ApiError && [401, 403].includes(reason.status)) {
            throw new ApiError(`${success ? 'Change saved. ' : ''}Operator access changed. Reload the page.`, reason.status);
          }
          if (!signal.aborted) setError(`Could not refresh print choices. Refresh files to retry. ${errorMessage(reason)}`);
        }
      }
      return next;
    }, next => {
      setEdits(next);
      if (action === 'upload') clearFile();
      setMessage(success);
    }, reason => {
      if (reason instanceof ApiError && reason.status === 401 && reason.code !== 'account_changed' && action === 'upload') {
        setError('Sign in again, then retry the selected file.');
      } else if (reason instanceof ApiError && [401, 403].includes(reason.status)) {
        accessLost(errorMessage(reason));
      } else if (reason instanceof ApiError && [404, 409].includes(reason.status)) {
        setEdits(undefined);
        setError(errorMessage(reason));
      } else if (action === 'publish' || action === 'discard') {
        setEdits(undefined);
        setError(`Could not confirm the change. Refresh files to check the draft. ${errorMessage(reason)}`);
      } else if (action === 'upload' && (!(reason instanceof ApiError) || reason.status >= 500)) {
        setError(`Could not confirm the upload. Retry with the selected file to avoid a duplicate. ${errorMessage(reason)}`);
      } else {
        setError(errorMessage(reason));
      }
    });
  }

  function reloadEdits() {
    setEdits(undefined);
    update('refresh', signal => apiRequest<ProjectEdits>(base, { signal }));
  }

  const loadWorkspace = useEffectEvent(() => { if (!busy && !edits) reloadEdits(); });
  useEffect(() => {
    if (workspaceOpen) loadWorkspace();
  }, [workspaceOpen]);

  function clearFile() {
    upload.clear();
    setFile(undefined);
    if (input.current) input.current.value = '';
  }

  function saveDraft() {
    if (!file || !edits) return;
    update('upload', signal => {
      const query = new URLSearchParams({
        name: file.name, uploadKey: upload.keyFor({ name: file.name, size: file.size, modified: file.lastModified }),
        expectedRevision: String(edits.revision),
      });
      return apiRequest<ProjectEdits>(`${base}?${query}`, {
        method: 'POST', signal, body: file,
        headers: { 'Content-Type': 'application/octet-stream', 'X-Expected-Operator': operatorId },
      });
    }, 'Private draft saved. Review the proposed name before publishing.');
  }

  function confirm({ edit, action }: Decision) {
    if (!edits) return;
    update(action, signal => apiRequest<ProjectEdits>(`${base}/${encodeURIComponent(edit.id)}/${action}`, {
      method: 'POST', signal, headers: { 'X-Expected-Operator': operatorId },
      body: JSON.stringify({ expectedRevision: edits.revision }),
    }), 'changes' in edit ? action === 'publish' ? 'Project snapshot published.' : 'Draft discarded. Working files were kept.'
      : action === 'publish' ? `Published ${edit.publishedName}.` : `Discarded ${edit.name}. The private copy is retained.`);
  }

  function snapshotRow(snapshot: ProjectSnapshot) {
    const reviewing = decision?.edit.id === snapshot.id;
    return <li key={snapshot.id}>
      <div className="edit-line">
        <strong>{snapshot.publishedAt ? 'Published' : 'Private snapshot'} · {new Date(snapshot.publishedAt ?? snapshot.createdAt).toLocaleString()}</strong>
        <span>{snapshot.fileCount} files in this version</span>
      </div>
      {snapshot.changes.map(item => {
        const url = item.downloadUrl && safeSameOriginUrl(item.downloadUrl);
        return <div key={item.path} className="edit-line">
          <span>{item.change} · {item.path}</span>
          {url && <a className="button button-quiet" download href={url} aria-label={`Download ${item.path}`}>Download</a>}
        </div>;
      })}
      {!snapshot.publishedAt && (reviewing ? <div className="edit-confirm" role="group" aria-label={`Confirm ${decision.action}`}>
        <p>{decision.action === 'publish'
          ? 'Make this version current, including the removals listed above? Existing requests keep their original files. Check any affected print options after publishing.'
          : 'Discard this snapshot? Working files stay in place.'}</p>
        <div className="edit-actions">
          <button type="button" className="button button-primary" disabled={busy} onClick={() => confirm(decision)}>
            {decision.action === 'publish' ? 'Confirm publication' : 'Confirm discard'}
          </button>
          <button type="button" className="button button-quiet" disabled={busy} onClick={() => setDecision(undefined)}>Cancel</button>
        </div>
      </div> : <div className="edit-actions">
        <button type="button" className="button button-primary" disabled={busy} onClick={() => setDecision({ edit: snapshot, action: 'publish' })}>Publish snapshot</button>
        <button type="button" className="button button-quiet" disabled={busy} onClick={() => setDecision({ edit: snapshot, action: 'discard' })}>Discard snapshot</button>
      </div>)}
    </li>;
  }

  function row(edit: ProjectEdit) {
    const url = safeSameOriginUrl(edit.downloadUrl);
    const date = edit.publishedAt ?? edit.createdAt;
    const reviewing = decision?.edit.id === edit.id;
    return <li key={edit.id}>
      <div className="edit-line">
        <div className="edit-details">
          <strong>{!edit.publishedAt && 'Proposed name: '}{edit.publishedName}</strong>
          <span>Original: {edit.name}</span>
          <span><LibraryFileSize value={String(edit.sizeBytes)} /> · {edit.publishedAt ? 'Published' : 'Saved'}{' '}
            <time dateTime={date}>{new Date(date).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}</time>
          </span>
        </div>
        <div className="edit-actions">
          {url ? <a className="button button-outline" download href={url} aria-label={`Download ${edit.publishedName}`}>Download</a>
            : <span>Download unavailable</span>}
          {!edit.publishedAt && !reviewing && <>
            <button className="button button-primary" type="button" disabled={busy || !!pending} onClick={() => setDecision({ edit, action: 'publish' })}>Publish</button>
            <button className="button button-quiet" type="button" disabled={busy} onClick={() => setDecision({ edit, action: 'discard' })}>Discard</button>
          </>}
        </div>
      </div>
      {reviewing && <div className="edit-confirm" role="group" aria-label={`Confirm ${decision.action}`}>
        {decision.action === 'publish'
          ? <p>Publish <strong>{edit.publishedName}</strong> as a separate file for print requests? Existing files stay unchanged. You won’t be able to restore the original import after publication.</p>
          : <p>Discard the draft for <strong>{edit.publishedName}</strong>? Its private copy stays in storage and still counts toward this project’s limits of 1 GiB and 1,000 saves.</p>}
        <div className="edit-actions">
          <button className="button button-primary" type="button" disabled={busy} onClick={() => confirm(decision)}>
            {decision.action === 'publish' ? 'Confirm publication' : 'Confirm discard'}
          </button>
          <button className="button button-quiet" type="button" disabled={busy} onClick={() => setDecision(undefined)}>Cancel</button>
        </div>
      </div>}
    </li>;
  }

  return <section className="project-file-editor" aria-label="Project file editor">
    {(workspaceOpen || open || edits) && <>
      {busy && <p role="status">Updating files…</p>}
      {message && <p className="notice notice-success" role="status">{message}</p>}
      {error && <p className="notice notice-error" role="alert">{error}</p>}
      {edits && <ProjectWorkspace project={project} operatorId={operatorId} revision={edits.revision} editorBusy={busy}
        direct={workspaceOpen} active={workspaceOpen ?? open} pendingSnapshot={!!pending}
        onEditsChanged={() => update('refresh', signal => apiRequest<ProjectEdits>(base, { signal }))}
        onAccessLost={() => accessLost('Operator access changed. Reload the page.')} />}
    </>}
    {pending && <ul>{snapshotRow(pending)}</ul>}
    <div className="edit-line">
      <button className="button button-outline" type="button" aria-expanded={open} disabled={busy} onClick={() => {
        if (!open && !workspaceOpen) reloadEdits();
        setOpen(!open);
      }}>{open ? 'Close file editor' : 'Add or manage files'}</button>
      {(open || workspaceOpen) && (!workspaceOpen || error || !edits) &&
        <button className="button button-quiet" type="button" disabled={busy} onClick={reloadEdits}>Refresh files</button>}
    </div>
    <div hidden={!open}>
      <div className="edit-upload">
        <label>STL or 3MF file
          <input ref={input} type="file" accept=".stl,.3mf" disabled={!edits || busy} onChange={event => {
            upload.clear();
            setFile(event.target.files?.[0]);
            setDecision(undefined);
            setMessage('');
            setError('');
          }} />
        </label>
        <button className="button button-primary" type="button" disabled={busy || !edits || !file} onClick={saveDraft}>Save private draft</button>
      </div>
      <p>Up to 256 MiB per file. Only operators can see drafts. Open drafts block restoring the original import.</p>
    </div>
    <div hidden={!open && !workspaceOpen}>
      {edits && <>
        {snapshots.some(snapshot => snapshot.publishedAt) && <>
          <h3>Project versions</h3>
          <ul>{snapshots.filter(snapshot => snapshot.publishedAt).map(snapshotRow)}</ul>
        </>}
        {drafts.length > 0 && <>
          <h3>Private drafts ({drafts.length} of 50)</h3>
          <ul>{drafts.map(row)}</ul>
        </>}
        {published.length > 0 && <>
          <h3>Published variants ({published.length})</h3>
          <ul>{published.map(row)}</ul>
        </>}
      </>}
    </div>
  </section>;
}
