import { useCallback, useEffect, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import type {
  OperatorWork, RequesterWork, PendingFulfillment, Printer, PrintRequestAction, PrintRequestDetail,
  PrintRequestEvent, PrintRequestPage, PrintRequestQueue, PrintRequestStatus,
  PrintRequestSummary as PrintRequest, PrintSettings, SessionUser,
} from '@print-pantry/contracts';
import { ApiError, apiRequest, errorMessage, safeSameOriginUrl, useResource } from './api.js';
import { preferenceName } from './PrintChoices.js';
import { FulfillmentReview, OwnedImports } from './PrintOperations.js';
import { PrinterStatusPanel } from './PrinterStatus.js';

type RequestResponse = { request: PrintRequestDetail };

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

function RequestCard({
  request,
  revision,
  isOperator,
  selectedNextId,
  printers,
  sourceAccess,
  onAction,
  onSelectNext,
}: {
  request: PrintRequest;
  revision?: number;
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
  const [decision, setDecision] = useState<{ action: PrintRequestAction; revision?: number }>();
  const confirm = decision?.revision === revision ? decision?.action : undefined;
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
    if (['cancel', 'decline', 'complete', 'fail'].includes(action) && confirm !== action) {
      setDecision({ action, revision });
      return;
    }
    setBusy(true);
    try {
      if (await onAction(request, action, note.trim() || undefined, action === 'assign' ? (printer ?? request.printer?.id) || null : undefined)) {
        setNote('');
        setHistoryRequest(null);
        if (historyOpen) await loadHistory();
      }
    } finally {
      setBusy(false);
      setDecision(undefined);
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
          <input disabled={busy} maxLength={2000} onChange={(event) => setNote(event.target.value)} value={note} />
        </label>
      )}
      {isOperator && status === 'queued' && !legacySelection && <div className="printer-assignment">
        <label>Printer<select aria-label="Printer" value={printer ?? request.printer?.id ?? ''} onChange={e => setPrinter(e.target.value)}><option value="">Unassigned</option>{printers.filter(p => p.available || p.id === request.printer?.id).map(p => <option key={p.id} value={p.id} disabled={!p.available}>{p.name}</option>)}</select></label>
        <button className="button button-outline" disabled={busy} onClick={() => void act('assign')}>Assign printer</button></div>}
      {confirm ? <div className="request-actions" role="group" aria-label="Confirm decision">
        <p>{confirm === 'fail' ? 'End this attempt and record the reason?' : `Confirm this decision for ${request.projectName}?`}</p>
        <button className="button button-primary" disabled={busy} onClick={() => void act(confirm)}>Confirm {confirm}</button>
        <button className="button button-quiet" disabled={busy} onClick={() => setDecision(undefined)}>Go back</button></div> : <div className="request-actions">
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

function LinkedRequest({ id, refresh, sourceAccess, onAction, onSelectNext }: {
  id: string; refresh: number;
} & Pick<React.ComponentProps<typeof RequestCard>, 'sourceAccess' | 'onAction' | 'onSelectNext'>) {
  const detail = useResource<RequestResponse>(`/api/requests/${encodeURIComponent(id)}`, refresh);
  if (detail.error) return <p role="alert">Could not load the linked request: {detail.error} <button onClick={detail.reload}>Retry</button></p>;
  if (!detail.data) return <p role="status">Loading linked request…</p>;
  return <RequestCard request={detail.data.request} printers={[]} sourceAccess={sourceAccess}
    isOperator={false} onAction={onAction} onSelectNext={onSelectNext} />;
}

function useQueueDraft() {
  const [snapshot, setSnapshot] = useState<PrintRequestQueue>();
  const [draft, setDraft] = useState<PrintRequest[]>();
  const queue = draft ?? snapshot?.items ?? [];
  const queueDirty = draft !== undefined;

  const replaceQueue = useCallback((next: PrintRequestQueue) => {
    setSnapshot(next);
    setDraft(undefined);
  }, []);

  function moveQueueItem(index: number, direction: -1 | 1) {
    const destination = index + direction;
    if (destination < 0 || destination >= queue.length) return;
    const next = [...queue];
    [next[index], next[destination]] = [next[destination], next[index]];
    setDraft(next);
  }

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

  return { queue, queueDirty, revision: snapshot?.revision, selectedNextId: snapshot?.selectedNextId,
    moveQueueItem, replaceQueue };
}

export function RequestsPage({ user }: { user: SessionUser }) {
  const isOperator = user.role === 'operator';
  const { hash } = useLocation();
  const linkedId = !isOperator ? /^#request-([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/i.exec(hash)?.[1] : undefined;
  const [requests, setRequests] = useState<PrintRequest[]>([]);
  const { queue, revision, selectedNextId, queueDirty, moveQueueItem, replaceQueue } = useQueueDraft();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [queueBusy, setQueueBusy] = useState(false);
  const [pending, setPending] = useState<PendingFulfillment[]>([]);
  const [preflightIssues, setPreflightIssues] = useState<Record<string, string>>({});
  const [settings, setSettings] = useState<PrintSettings>();
  const [historyPage, setHistoryPage] = useState(isOperator ? 0 : 1);
  const [historyTotal, setHistoryTotal] = useState(0);
  const [loaded, setLoaded] = useState(false);
  const [loadedView, setLoadedView] = useState(0);
  const offPage = linkedId && !requests.some(request => request.id === linkedId);

  useEffect(() => {
    if (linkedId && loaded && !loading) document.getElementById(offPage ? 'linked-request' : `request-${linkedId}`)?.scrollIntoView?.();
  }, [linkedId, loaded, loading, offPage]);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function load() {
      setLoading(true);
      setError('');
      try {
        if (isOperator && !historyPage) {
          const work = await apiRequest<OperatorWork>('/api/requests/work', { signal });
          if (signal.aborted) return;
          setRequests(work.requests);
          setPending(work.pending);
          setSettings(work.settings);
          replaceQueue({
            items: work.requests.filter(item => item.status === 'queued').sort((a, b) => a.queuePosition! - b.queuePosition!),
            revision: work.settings.revision, selectedNextId: work.selectedNextId,
          });
        } else if (isOperator) {
          const history = await apiRequest<PrintRequestPage>(`/api/requests?scope=history&page=${historyPage}&pageSize=20`, { signal });
          if (signal.aborted) return;
          setRequests(history.items);
          setHistoryTotal(history.total);
        } else {
          const own = await apiRequest<RequesterWork>(`/api/requests/mine?page=${historyPage}&pageSize=20`, { signal });
          if (signal.aborted) return;
          setRequests([...own.active, ...own.history.items]);
          setHistoryTotal(own.history.total);
          setPending(own.pending);
        }
        setLoaded(true);
        setLoadedView(historyPage);
      } catch (reason) {
        if (!signal.aborted) setError(`Could not load requests: ${errorMessage(reason)}`);
      } finally {
        if (!signal.aborted) setLoading(false);
      }
    }
    void load();
    return () => controller.abort();
  }, [isOperator, refresh, historyPage, replaceQueue]);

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
    setQueueBusy(true);
    try {
      await apiRequest<RequestResponse>(`/api/requests/${encodeURIComponent(request.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({
          action,
          ...(action === 'complete' || action === 'fail' ? { attemptId: request.activeAttemptId } : {}),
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
      if (['approve', 'start', 'retry'].includes(action) && reason instanceof ApiError && reason.code === 'file_unavailable') {
        setPreflightIssues(current => ({ ...current, [request.id]: reason.message }));
        setError(`Cannot ${action} this print: ${reason.message}. Restore the original managed files and retry, or close this request and choose new files.`);
      } else setError(`Could not update request: ${errorMessage(reason)}`);
      return false;
    } finally { setQueueBusy(false); }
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
      const result = await apiRequest<PrintRequestQueue>('/api/requests/queue/next', {
        method: 'POST',
        body: JSON.stringify({ requestId, expectedRevision: revision }),
      });
      replaceQueue(result);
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

  async function saveQueueOrder() {
    if (revision === undefined || queueBusy || loading) return;
    setQueueBusy(true);
    setError('');
    setMessage('');
    try {
      const result = await apiRequest<PrintRequestQueue>('/api/requests/queue', {
        method: 'PUT',
        body: JSON.stringify({ orderedIds: queue.map((request) => request.id), expectedRevision: revision }),
      });
      replaceQueue(result);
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

  const sourceAccess = isOperator || user.canAccessSourceFiles;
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
        <h1>{isOperator ? 'Print queue' : 'Your requests'}</h1>
        <button className="button button-outline" disabled={loading || queueBusy || queueDirty} onClick={changed} type="button">Refresh</button>
      </section>
      {(error || message) && <p className={`notice ${error ? 'notice-error' : 'notice-success'}`} role={error ? 'alert' : 'status'}>{error || message}</p>}
      {linkedId && offPage && <section id="linked-request" className="request-list-section" aria-label="Linked request">
        <h2>Linked request</h2>
        <LinkedRequest key={linkedId} id={linkedId} refresh={refresh} sourceAccess={sourceAccess}
          onAction={performAction} onSelectNext={chooseNext} />
      </section>}
      {isOperator && <nav className="operation-tabs" aria-label="Queue views"><button aria-pressed={!historyPage} disabled={queueDirty || queueBusy} onClick={() => setHistoryPage(0)}>Active work</button><button aria-pressed={!!historyPage} disabled={queueDirty || queueBusy} onClick={() => setHistoryPage(1)}>History</button></nav>}
      {isOperator && settings && !historyPage && !queueDirty && <div className="queue-printers">
        {settings.printers.length > 0 && <PrinterStatusPanel printers={settings.printers} refresh={refresh} />}
        <Link to="/settings/printers">Manage printers</Link>
        <Link to="/settings/materials">Materials &amp; colors</Link>
      </div>}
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
        <div className="request-list">{items.map(request => <RequestCard
          key={`${request.id}:${request.status}:${request.activeAttemptId ?? ''}`} revision={revision}
          isOperator={isOperator} sourceAccess={sourceAccess} printers={settings?.printers ?? []}
          onAction={performAction} onSelectNext={chooseNext} request={request} selectedNextId={selectedNextId} />)}</div>
      </section>)}
      {!!historyPage && (historyPage > 1 || historyTotal > 20) && <nav aria-label="Request history pages"><button disabled={historyPage === 1} onClick={() => setHistoryPage(historyPage - 1)}>Previous history</button> Page {historyPage} <button disabled={historyPage * 20 >= historyTotal} onClick={() => setHistoryPage(historyPage + 1)}>Next history</button></nav>}
      {!isOperator && <OwnedImports refresh={refresh} />}
    </main>
  );
}
