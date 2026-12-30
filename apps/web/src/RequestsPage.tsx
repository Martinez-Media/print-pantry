import { useCallback, useEffect, useLayoutEffect, useState, type ReactNode } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { Files, History, Info, NotebookPen, RefreshCw } from 'lucide-react';
import type {
  OperatorWork, RequesterWork, PendingFulfillment, Printer, PrintReceipt, PrintRequestAction, PrintRequestDetail,
  PrintRequestEvent, PrintRequestPage, PrintRequestQueue, PrintRequestStatus,
  PrintRequestSummary as PrintRequest, PrintSettings, SessionUser,
} from '@print-pantry/contracts';
import { ApiError, apiRequest, errorMessage, safeSameOriginUrl, useResource } from './api.js';
import { preferenceName } from './PrintChoices.js';
import { detailNames } from '@print-pantry/contracts';
import { PreparePrint } from './PreparePrint.js';
import { formatDate, FulfillmentReview, JobHeader } from './PrintOperations.js';
import { PrinterStatusPanel } from './PrinterStatus.js';
import { QueueViews } from './Workshop.js';
import './requests-page.css';

type RequestResponse = { request: PrintRequestDetail };
type ReceiptResponse = { receipt: PrintReceipt };
const closedStatuses = ['completed', 'declined', 'canceled'];

const nextStep = {
  requested: 'An operator will review the print.',
  queued: 'An operator will start the print.',
  printing: 'An operator will check the result.',
  failed: 'An operator will review the failure and decide whether to retry.',
  completed: 'Your print is finished.',
  declined: 'The operator declined this print.',
  canceled: 'This print was canceled.',
};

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

function SubmissionHistory({ id }: { id: string }) {
  const result = useResource<ReceiptResponse>(`/api/fulfillments/${encodeURIComponent(id)}/receipt`);
  if (result.error) return <li>Could not load submission. <button className="text-button" onClick={result.reload}>Retry</button></li>;
  if (!result.data) return <li>Loading submission…</li>;
  const { receipt } = result.data;
  return <li><strong>{receipt.importId ? 'Print requested by link' : 'Print submitted'}</strong>
    <time dateTime={receipt.createdAt}> · {formatDate(receipt.createdAt)}</time></li>;
}

function RequestCard({
  request,
  revision,
  user,
  selectedNextId,
  printers,
  sourceAccess,
  disabled,
  linked,
  order,
  preflightIssue,
  onAction,
  onSelectNext,
}: {
  request: PrintRequest;
  revision?: number;
  user: SessionUser;
  selectedNextId?: string | null;
  printers: Printer[];
  sourceAccess: boolean;
  disabled: boolean;
  linked?: boolean;
  order?: ReactNode;
  preflightIssue?: string;
  onAction: (request: PrintRequest, action: PrintRequestAction, note?: string, printerId?: string | null) => Promise<boolean>;
  onSelectNext: (requestId: string) => Promise<void>;
}) {
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);
  const busy = disabled || saving;
  const [panel, setPanel] = useState<'files' | 'history' | 'note'>();
  const historyOpen = panel === 'history';
  const [historyRequest, setHistoryRequest] = useState<PrintRequestDetail | null>(null);
  const [decision, setDecision] = useState<{ action: PrintRequestAction; revision?: number }>();
  const confirm = decision?.revision === revision ? decision?.action : undefined;
  const [assignment, setAssignment] = useState<{ id: string; revision?: number }>();
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState('');
  const status = request.status.toLowerCase();
  const isOperator = user.role === 'operator';
  const canCancel = request.requester.id === user.id && ['requested', 'queued', 'failed'].includes(status);
  const canReview = isOperator && status === 'requested';
  const legacySelection = request.selected.some(s => s.unavailableReason === 'not_printable');
  const canStart = isOperator && status === 'queued' && selectedNextId === request.id;
  const canComplete = isOperator && status === 'printing';
  const unavailable = request.selected.find(s => s.available === false);
  const blocked = !!unavailable || !!preflightIssue;
  const active = !closedStatuses.includes(status);
  const reference = `Request ${request.id.replace(/^([a-f0-9]{8})-.+$/i, '$1')}`;
  const hasColors = sourceAccess && request.selected.some(file => file.colors?.length);
  const color = request.preference ? preferenceName(request.preference, request.swatch)
    : [request.material, request.color].filter(Boolean).join(' · ') || 'Operator choice';
  const printerId = (assignment?.revision === revision ? assignment?.id : undefined) ?? request.printer?.id ?? '';
  const changedPrinter = printerId !== (request.printer?.id ?? '');
  const assigned = printers.find(p => p.id === request.printer?.id);
  const printerUnavailable = request.printer && !assigned?.available;
  const availablePrinters = printers.filter(p => p.available);
  const onlyPrinter = availablePrinters.length === 1 ? availablePrinters[0] : undefined;
  const canAddNote = isOperator && (canReview || status === 'failed' || canStart || (legacySelection && status === 'queued'));
  const panelId = `request-${request.id}-panel`;
  const operatorNote = isOperator && active && <label className="operator-note">Operator note
    <input disabled={busy} maxLength={2000} onChange={(event) => setNote(event.target.value)} value={note} />
  </label>;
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

  async function act(action: PrintRequestAction, assignedPrinter?: string | null) {
    if (['cancel', 'decline', 'complete', 'fail'].includes(action) && confirm !== action) {
      setDecision({ action, revision });
      return;
    }
    setSaving(true);
    try {
      if (await onAction(request, action, action === 'assign' ? undefined : note.trim() || undefined, assignedPrinter)) {
        if (action !== 'assign') setNote('');
        setAssignment(undefined);
        setHistoryRequest(null);
        if (historyOpen) await loadHistory();
      }
    } finally {
      setSaving(false);
      setDecision(undefined);
    }
  }

  return (
    <article className="request-card" id={`request-${request.id}`} tabIndex={-1}
      data-linked={linked || undefined} aria-label={`${request.projectName} · ${reference}`}>
      {order}
      <JobHeader item={request} reference={reference} quantity={request.quantity} color={hasColors ? `Default: ${color}` : color}>
        <div className="job-stage">
          <span className={`request-status status-${status}`}>{requestStatusLabel(request.status)}</span>
          {isOperator && selectedNextId === request.id && <strong className="next-badge">Next</strong>}
          {active && blocked && <strong className="source-warning">Blocked</strong>}
          {(request.printer || status === 'queued' || status === 'printing') &&
            <p>Printer: <span>{(status === 'queued' && assigned?.name) || request.printer?.name || 'Unassigned'}</span></p>}
          {canReview && onlyPrinter && !request.printer && <p>On approval: {onlyPrinter.name}</p>}
          {!isOperator && <p>{blocked && active ? 'An operator needs to check the files.' : nextStep[request.status]}</p>}
        </div>
      </JobHeader>
      {request.customization && <div className="request-parameters">
        <strong>{request.customization.name}</strong>
        <p>{Object.entries(request.customization.values).map(([key, value]) =>
          `${key.replaceAll('_', ' ')}: ${String(value)}`).join(' · ')}</p>
      </div>}
      {request.detail && request.detail !== 'operator' && <p>Detail: <strong>{detailNames[request.detail]}</strong></p>}
      {!sourceAccess && request.optionName && <p>{request.optionName}</p>}
      {!sourceAccess && !!request.requestedColors?.length && <div className="requested-colors">
        {request.requestedColors.map((color, i) => <div key={i}><span className="swatch-dot" style={{ backgroundColor: color.hex }} />
          {color.label} · {color.special && 'Special request · '}{color.hex}</div>)}
      </div>}
      {hasColors && <div className="requested-colors">
        <strong>Model colors</strong>
        {request.selected.map(file => file.colors?.map(color => <div key={`${file.versionId}:${color.slot}`}>
          <span className="swatch-dot" style={{ backgroundColor: color.hex }} aria-hidden />
          <span>{file.relativePath || file.name} / {color.label}: {color.swatch
            ? `${color.swatch.material} · ${color.swatch.color}` : color.keepOriginal ? 'Original' : 'Special request'} {color.hex}</span>
        </div>))}
      </div>}
      {active && blocked && <div className="source-warning" role="status">
        {preflightIssue || unavailableSourceMessage(unavailable?.unavailableReason)}
        {isOperator && !legacySelection && ' Restore the original files, then refresh.'}
      </div>}
      {isOperator && status === 'queued' && !legacySelection && (availablePrinters.length > 0 || request.printer) && <div className="printer-assignment">
        {onlyPrinter && !printerUnavailable
          ? <button className="button button-quiet" disabled={busy} onClick={() => void act('assign', request.printer ? null : onlyPrinter.id)}>
            {request.printer ? 'Unassign printer' : `Assign to ${onlyPrinter.name}`}
          </button>
          : <>
            <label>Printer<select aria-label="Printer" disabled={busy} value={printerId} onChange={e => setAssignment({ id: e.target.value, revision })}>
              <option value="">Unassigned</option>
              {printers.filter(p => p.available || p.id === request.printer?.id).map(p => <option key={p.id} value={p.id} disabled={!p.available}>{p.name}</option>)}
            </select></label>
            <button className="button button-outline" disabled={busy || !changedPrinter} onClick={() => void act('assign', printerId || null)}>Assign printer</button>
            {changedPrinter ? <small>Save the printer assignment before choosing or starting the print.</small>
              : printerUnavailable && <small>Choose an available printer or clear the assignment.</small>}
          </>}
      </div>}
      {isOperator && status === 'queued' && request.printer && !blocked && !changedPrinter && !printerUnavailable &&
        <PreparePrint key={`${assigned?.id}:${assigned?.name}:${assigned?.model}`} request={request} />}
      <div className="job-tools" role="group" aria-label="Request tools">
        <button type="button" aria-expanded={panel === 'files'} aria-controls={panelId}
          onClick={() => setPanel(panel === 'files' ? undefined : 'files')}>
          {sourceAccess ? <><Files size={16} aria-hidden />Files <span className="file-total">{request.selected.length}</span></>
            : <><Info size={16} aria-hidden />Details</>}
        </button>
        <button type="button" aria-label="Request history" aria-expanded={historyOpen} aria-controls={panelId}
          onClick={() => {
            setPanel(historyOpen ? undefined : 'history');
            if (!historyOpen && !historyRequest && !historyLoading) void loadHistory();
          }}><History size={16} aria-hidden />History</button>
        {canAddNote && <button type="button" aria-expanded={panel === 'note'} aria-controls={panelId}
          onClick={() => setPanel(panel === 'note' ? undefined : 'note')}>
          <NotebookPen size={16} aria-hidden />{note.trim() ? 'Edit note' : 'Add note'}
        </button>}
      </div>
      <div id={panelId} className="job-panel" hidden={!panel || (panel === 'note' && !canAddNote)}>
        {panel === 'files' && <div className="job-details">
          {request.optionName && <p>Option: {request.optionName}</p>}
          {request.profileId && <p>Profile: {request.profileId}</p>}
          {sourceAccess && request.variantNote && <p>Variant: {request.variantNote}</p>}
          {sourceAccess && (request.selected.length === 0 ? <p>No source snapshot available</p> :
            <ul className="request-source-list" aria-label="Requested source snapshots">
              {request.selected.map(selection => {
                const downloadUrl = safeSameOriginUrl(selection.downloadUrl);
                return <li key={`${selection.assetId}-${selection.versionId}`}>
                  <span>{selection.relativePath || selection.name || selection.assetId}</span>
                  {selection.variant && <span>{selection.variant}</span>}
                  <strong>× {selection.count ?? 1}</strong>
                  {downloadUrl ? <a href={downloadUrl} download>Download version</a> : <small>Exact version unavailable</small>}
                </li>;
              })}
            </ul>)}
          {request.submissionId && <p>Files confirmed · Submission {request.submissionId.slice(0, 8)}</p>}
          <p>Last updated: {formatDate(request.updatedAt)}</p>
        </div>}
        {historyOpen && <div className="request-history">
          {historyLoading && <p role="status">Loading request history…</p>}
          {historyError && <p role="alert">{historyError} <button className="text-button" onClick={() => void loadHistory()} type="button">Retry history</button></p>}
          {!historyLoading && !historyError && <ol aria-label="Print timeline">
            {request.submissionId && <SubmissionHistory id={request.submissionId} />}
            {history.map((entry, index) => <li key={entry.id ?? index}>
              <strong>{entry.action === 'submit' && request.submissionId ? 'Files confirmed' : requestHistoryLabel(entry)}</strong>
              {entry.actor?.username && <span> by {entry.actor.username}</span>}
              {formatDate(entry.createdAt) && <time> · {formatDate(entry.createdAt)}</time>}
              {sourceAccess && entry.note && <p>{entry.note}</p>}
            </li>)}
          </ol>}
          {!historyLoading && !historyError && !request.submissionId && history.length === 0 && <p>No history has been recorded yet.</p>}
          {!!historyRequest?.attempts?.length && <><h4>Print attempts</h4><ol>{historyRequest.attempts.map(a => <li key={a.id}>{a.status} · {a.printer?.name || 'Unassigned'} · {formatDate(a.startedAt)}{sourceAccess && a.reason && ` · ${a.reason}`}</li>)}</ol></>}
        </div>}
        {canAddNote && panel === 'note' && <>
          {operatorNote}
          <small>Saved with your next status change.</small>
        </>}
      </div>
      {canComplete && operatorNote}
      {confirm ? <div className="request-actions" role="group" aria-label="Confirm decision">
        <p>{confirm === 'fail' ? 'End this attempt and record the reason?' : `Confirm this decision for ${request.projectName}?`}</p>
        <button className="button button-primary" disabled={busy || (confirm === 'fail' && !note.trim())} onClick={() => void act(confirm)}>Confirm {confirm}</button>
        <button className="button button-quiet" disabled={busy} onClick={() => setDecision(undefined)}>Go back</button></div> : <div className="request-actions">
        {canCancel && <button className="button button-outline" disabled={busy} onClick={() => void act('cancel')} type="button">Cancel request</button>}
        {canReview && <>
          <button className="button button-primary" disabled={busy || blocked} onClick={() => void act('approve')} type="button">Approve and queue</button>
          <button className="button button-outline" disabled={busy} onClick={() => void act('decline')} type="button">Decline</button>
        </>}
        {isOperator && status === 'queued' && legacySelection && <button className="button button-outline" disabled={busy} onClick={() => void act('decline')}>Decline</button>}
        {isOperator && status === 'queued' && !legacySelection && selectedNextId !== request.id && <button className="button button-outline" disabled={busy || blocked || changedPrinter} onClick={() => void onSelectNext(request.id)} type="button">Choose next</button>}
        {canStart && !legacySelection && <>
          <button className="button button-primary" disabled={busy || blocked || !!printerUnavailable || changedPrinter} onClick={() => void act('start')} type="button">Mark printing</button>
          <small>Start the printer manually. This only updates tracking.</small>
        </>}
        {canComplete && <button className="button button-primary" disabled={busy} onClick={() => void act('complete')} type="button">Mark completed</button>}
        {canComplete && <button className="button button-outline" disabled={busy || !note.trim()} onClick={() => void act('fail')}>Record failure</button>}
        {canComplete && <small>To record a failure, enter a reason in the operator note.</small>}
        {isOperator && status === 'failed' && <><button className="button button-primary" disabled={busy || blocked} onClick={() => void act('retry')}>Retry print</button>
          <button className="button button-quiet" disabled={busy} onClick={() => void act('decline')}>Decline</button></>}
      </div>}
    </article>
  );
}

function useLinkedFocus(id: string | undefined, stage?: string) {
  const { key } = useLocation();
  useLayoutEffect(() => {
    if (!id) return;
    const target = document.getElementById(id);
    target?.focus({ preventScroll: true });
    target?.scrollIntoView?.({ block: 'center' });
  }, [id, key, stage]);
}

function LinkedPrint({ path, refresh, showReceipt, showRequest }: {
  path: string; refresh: number;
  showReceipt: (receipt: PrintReceipt) => ReactNode;
  showRequest: (request: PrintRequest) => ReactNode;
}) {
  const { data, error, reload } = useResource<RequestResponse | ReceiptResponse>(path, refresh);
  const receipt = data && 'receipt' in data ? data.receipt : undefined;
  const request = data && 'request' in data ? data.request : undefined;
  useLinkedFocus(request ? `request-${request.id}` : receipt && !receipt.printRequestId ? `submission-${receipt.id}` : undefined);
  if (error) return <p role="alert">Could not load the linked request: {error} <button onClick={reload}>Retry</button></p>;
  if (receipt?.printRequestId) return <LinkedPrint path={`/api/requests/${encodeURIComponent(receipt.printRequestId)}`}
    refresh={refresh} showReceipt={showReceipt} showRequest={showRequest} />;
  if (receipt) return showReceipt(receipt);
  if (request) return showRequest(request);
  return <p role="status">Loading linked request…</p>;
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
    setDraft(next.every((item, i) => item.id === snapshot?.items[i].id) ? undefined : next);
  }

  useEffect(() => {
    if (!queueDirty) return;
    const beforeUnload = (event: BeforeUnloadEvent) => event.preventDefault();
    const beforeLink = (event: MouseEvent) => {
      if (event.target instanceof Element && event.target.closest('a[href]:not([aria-disabled=true])') && !window.confirm('Leave without saving the queue order?')) {
        event.preventDefault(); event.stopPropagation();
      }
    };
    window.addEventListener('beforeunload', beforeUnload);
    document.addEventListener('click', beforeLink, true);
    return () => { window.removeEventListener('beforeunload', beforeUnload); document.removeEventListener('click', beforeLink, true); };
  }, [queueDirty]);

  return { queue, queueDirty, revision: snapshot?.revision, selectedNextId: snapshot?.selectedNextId,
    moveQueueItem, replaceQueue, discard: () => setDraft(undefined) };
}

export function RequestsPage({ user }: { user: SessionUser }) {
  const isOperator = user.role === 'operator';
  const { hash, search } = useLocation();
  const navigate = useNavigate();
  const target = /^#(request|submission|import)-([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/.exec(hash.toLowerCase());
  const kind = target?.[1];
  const linkedId = target?.[2];
  const [requests, setRequests] = useState<PrintRequest[]>([]);
  const { queue, revision, selectedNextId, queueDirty, moveQueueItem, replaceQueue, discard } = useQueueDraft();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [queueBusy, setQueueBusy] = useState(false);
  const [pending, setPending] = useState<PendingFulfillment[]>([]);
  const [waiting, setWaiting] = useState<PrintReceipt[]>([]);
  const [closed, setClosed] = useState<PrintReceipt[]>([]);
  const [preflightIssues, setPreflightIssues] = useState<Record<string, string>>({});
  const [settings, setSettings] = useState<PrintSettings>();
  const page = Number(new URLSearchParams(search).get('history'));
  const historyPage = Number.isInteger(page) && page > 0 && page <= 1000000 ? page : isOperator ? 0 : 1;
  const [historyTotal, setHistoryTotal] = useState(0);
  const [loaded, setLoaded] = useState(false);
  const [loadedView, setLoadedView] = useState(0);
  const linkedRequest = linkedId && requests.find(r => kind === 'request' ? r.id === linkedId : kind === 'submission' && r.submissionId === linkedId);
  const linkedReceipts = kind === 'import' ? [...pending, ...waiting].filter(item => item.importId === linkedId)
    : kind === 'submission' ? [...pending, ...waiting, ...closed].filter(item => item.id === linkedId) : [];
  const receipt = linkedReceipts[0];
  const focusId = linkedRequest ? `request-${linkedRequest.id}` : receipt ? `submission-${receipt.id}` : undefined;
  const offPage = linkedId && !focusId;
  useLinkedFocus(loaded && historyPage === loadedView ? focusId : undefined, linkedRequest ? linkedRequest.status : receipt?.withdrawnAt ?? undefined);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function load() {
      setLoading(true);
      try {
        if (isOperator && !historyPage) {
          const work = await apiRequest<OperatorWork>('/api/requests/work', { signal });
          if (signal.aborted) return;
          setRequests(work.requests);
          setPending(work.pending);
          setPreflightIssues({});
          setSettings(work.settings);
          replaceQueue({
            items: work.requests.filter(item => item.status === 'queued').sort((a, b) => a.queuePosition! - b.queuePosition!),
            revision: work.settings.revision, selectedNextId: work.selectedNextId,
          });
        } else if (isOperator) {
          const history = await apiRequest<PrintRequestPage>(`/api/requests?scope=history&page=${historyPage}&pageSize=20`, { signal });
          if (signal.aborted) return;
          setRequests(history.items);
          setPending([]);
          setHistoryTotal(history.total);
        } else {
          const own = await apiRequest<RequesterWork>(`/api/requests/mine?page=${historyPage}&pageSize=20`, { signal });
          if (signal.aborted) return;
          setRequests([...own.active, ...own.history.items]);
          setHistoryTotal(own.history.total);
          setPending(own.pending);
          setWaiting(own.waiting ?? []);
          setClosed(own.closed ?? []);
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

  function reload() {
    setLoading(true);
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
          ...(revision !== undefined ? { expectedRevision: revision } : {}),
        }),
      });
      const outcome = {
        approve: 'approved and queued', decline: 'declined', cancel: 'canceled',
        start: 'started printing', complete: 'completed', assign: 'printer assignment updated', fail: 'marked failed', retry: 'queued for retry',
      }[action];
      setMessage(`Request ${request.id.slice(0, 8)} ${outcome}.`);
      setPreflightIssues(current => { const next = { ...current }; delete next[request.id]; return next; });
      reload();
      return true;
    } catch (reason) {
      if (reason instanceof ApiError && reason.status === 409 && reason.currentRevision !== undefined) {
        setError(`Request was not updated: ${reason.message}. Review the refreshed queue before retrying.`);
        reload();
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
        reload();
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
      if (reason instanceof ApiError && reason.status === 409) {
        setMessage('The queue changed elsewhere, so the latest queue has been loaded.');
        reload();
      }
      else setError(`Could not reorder the queue: ${errorMessage(reason)}`);
    } finally {
      setQueueBusy(false);
    }
  }

  async function withdraw(id: string) {
    if (queueBusy || loading || queueDirty) return;
    setQueueBusy(true);
    setMessage('');
    setError('');
    try {
      await apiRequest(`/api/fulfillments/${encodeURIComponent(id)}/withdraw`, { method: 'POST', body: '{}' });
      setMessage('Your print was withdrawn. The model, shared import and other requests are unchanged.');
      navigate(`#submission-${id}`, { replace: true });
      reload();
    } catch (reason) {
      setError(`Could not withdraw your print: ${errorMessage(reason)}`);
      if (reason instanceof ApiError && reason.status === 409) {
        navigate(`#submission-${id}`, { replace: true });
        reload();
      }
    } finally { setQueueBusy(false); }
  }

  if (loading && (!loaded || historyPage !== loadedView)) return <section className="requests-state" aria-live="polite"><span className="spinner" />Loading requests…</section>;
  const changed = () => { setError(''); reload(); };
  if (error && (!loaded || historyPage !== loadedView)) return <section className="requests-state"><p className="notice notice-error" role="alert">{error}</p><button className="button button-outline" onClick={changed} type="button">Try again</button></section>;

  const sourceAccess = isOperator || user.canAccessSourceFiles;
  const disabled = loading || queueBusy || queueDirty;
  const active = requests.filter(r => !closedStatuses.includes(r.status));
  const history = requests.filter(r => closedStatuses.includes(r.status));
  const attention = active.filter(r => r.status === 'requested' || r.status === 'failed');
  const printing = active.filter(r => r.status === 'printing');

  function switchView(page: number) {
    navigate({ search: page ? `?history=${page}` : '', hash: '' }, { replace: true });
    setError('');
    setMessage('');
  }
  function confirmed(requestId: string) {
    navigate(`#request-${requestId}`, { replace: true });
    setMessage('Files confirmed. Review the print before adding it to the queue.');
    changed();
  }
  function review(item: PendingFulfillment | PrintReceipt, linked = linkedReceipts.includes(item)) {
    return <FulfillmentReview key={item.id} item={item} userId={user.id} linked={linked}
      revision={isOperator && !historyPage ? revision : undefined} disabled={disabled}
      onSaved={confirmed} onConflict={reason => {
        setMessage('');
        setError(`Could not confirm ${item.projectName} (${item.id.slice(0, 8)}): ${reason}`);
        navigate(`#submission-${item.id}`, { replace: true });
        reload();
      }} onBusy={setQueueBusy} onWithdraw={withdraw} />;
  }
  function job(request: PrintRequest, order?: ReactNode, linked = focusId === `request-${request.id}`) {
    return <RequestCard key={`${request.id}:${request.status}:${request.activeAttemptId ?? ''}`} revision={revision}
      user={user} sourceAccess={sourceAccess} printers={settings?.printers ?? []}
      disabled={disabled || (isOperator && !!historyPage)} linked={linked} order={order} preflightIssue={preflightIssues[request.id]}
      onAction={performAction} onSelectNext={chooseNext} request={request} selectedNextId={selectedNextId} />;
  }
  function group(title: string, items: PrintRequest[], receipts: (PendingFulfillment | PrintReceipt)[] = []) {
    if (!items.length && !receipts.length) return null;
    return <section key={title} className="request-list-section" aria-label={title}>
      {!(isOperator && title === 'History') && <div className="section-heading"><h2>{title}</h2></div>}
      {[...receipts, ...items].sort((a, b) => title === 'History'
        ? Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.id.localeCompare(a.id) : 0)
        .map(item => 'status' in item ? job(item) : review(item))}
    </section>;
  }
  function move(index: number, direction: -1 | 1) {
    setMessage('');
    setError('');
    moveQueueItem(index, direction);
  }
  return (
    <main className="content-wrap requests-page">
      <section className="requests-heading">
        <h1 className="sr-only">{isOperator ? 'Print queue' : 'Your requests'}</h1>
        {isOperator && <QueueViews current={historyPage ? 'history' : 'active'} disabled={disabled} onSelect={switchView} />}
        <button className="button button-outline queue-refresh" aria-label="Refresh" title="Refresh" disabled={disabled}
          onClick={() => { setMessage(''); changed(); }} type="button"><RefreshCw size={18} aria-hidden /><span>Refresh</span></button>
      </section>
      {(error || message) && <p className={`notice ${error ? 'notice-error' : 'notice-success'}`} role={error ? 'alert' : 'status'}>{error || message}</p>}
      {queueDirty && <div className="order-draft">
        <strong role="status">Save or discard the new order to update prints.</strong>
        <button className="button button-primary" disabled={loading || queueBusy} onClick={() => void saveQueueOrder()}>Save queue order</button>
        <button className="button button-quiet" disabled={loading || queueBusy} onClick={() => { discard(); setError(''); }}>Discard order</button>
      </div>}
      {kind === 'import' && linkedReceipts.length > 1 && <p role="status">{linkedReceipts.length} prints from this link are highlighted.</p>}
      {offPage && !loading && (kind === 'import' ? <p role="status">No prints from this link are waiting for file selection.</p>
        : <section id="linked-request" className="request-list-section" aria-label="Linked request">
          <div className="section-heading"><h2>Linked request</h2></div>
          <LinkedPrint key={hash} refresh={refresh}
            path={kind === 'submission' ? `/api/fulfillments/${linkedId}/receipt` : `/api/requests/${linkedId}`}
            showReceipt={item => review(item, true)} showRequest={request => job(request, undefined, true)} />
        </section>)}
      {!isOperator && <>
        {group('Active requests', active, [...pending, ...waiting])}
        {!active.length && !waiting.length && !pending.length && !offPage && <p className="empty-note">No active prints. <Link to="/">Browse projects</Link> or <Link to="/imports#add">request from a link</Link>.</p>}
      </>}
      {isOperator && !historyPage && <>
        {group('Needs attention', attention, pending)}
        {group('Printing', printing)}
        {!active.length && !pending.length && !offPage && <p className="empty-note">No active prints. <Link to="/imports">Review model links</Link> or check History for finished prints.</p>}
        {!!queue.length && <section className="request-list-section" aria-labelledby="queue-heading">
          <div className="section-heading"><h2 id="queue-heading">Queue order</h2></div>
          <ol className="job-order">{queue.map((request, index) => {
            const name = `${request.projectName} ${request.id.slice(0, 8)}`;
            return <li key={request.id}>{job(request, <div className="queue-controls">
              <span className="queue-position" aria-label={`Position ${index + 1}`}>{index + 1}</span>
              <button aria-label={`Move ${name} earlier`} className="button button-small button-quiet"
                disabled={loading || queueBusy || index === 0} onClick={() => move(index, -1)}>Earlier</button>
              <button aria-label={`Move ${name} later`} className="button button-small button-quiet"
                disabled={loading || queueBusy || index === queue.length - 1} onClick={() => move(index, 1)}>Later</button>
            </div>)}</li>;
          })}</ol>
        </section>}
      </>}
      {isOperator && settings && !historyPage && <div className="queue-printers">
        {settings.printers.length > 0 && <PrinterStatusPanel printers={settings.printers} refresh={refresh} />}
        <Link to="/settings/printers">Manage printers</Link>
        <Link to="/settings/materials">Materials &amp; colors</Link>
      </div>}
      {!!historyPage && group('History', history, closed)}
      {isOperator && !!historyPage && !history.length && !offPage && <p className="empty-note">Completed, canceled and declined prints will appear here.</p>}
      {!!historyPage && (historyPage > 1 || historyTotal > 20) && <nav aria-label="Request history pages">
        <button disabled={disabled || historyPage === 1} onClick={() => switchView(historyPage - 1)}>Previous history</button> Page {historyPage}{' '}
        <button disabled={disabled || historyPage * 20 >= historyTotal} onClick={() => switchView(historyPage + 1)}>Next history</button>
      </nav>}
    </main>
  );
}
