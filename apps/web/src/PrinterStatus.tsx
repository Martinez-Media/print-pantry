import { useEffect, useState } from 'react';
import type { Printer, PrinterStatus, SpoolDetails } from '@print-pantry/contracts';
import { apiRequest, errorMessage } from './api.js';
import './printer-status.css';

export const connectionLabel = {
  disconnected: 'Disconnected', waiting: 'Waiting for a report', receiving: 'Receiving reports', stale: 'Stale report',
};

function Spool({ material, color }: SpoolDetails) {
  return <span className="spool-details">{material ?? 'Unknown material'}
    {color ? <><span className="swatch-dot" aria-hidden="true" style={{ backgroundColor: color }} />{color}</> : ' · Unknown color'}
  </span>;
}

function StudioReference({ attempt }: { attempt: NonNullable<PrinterStatus['activeAttempt']> }) {
  const [feedback, setFeedback] = useState('');
  async function copy() {
    try {
      await navigator.clipboard.writeText(attempt.reference);
      setFeedback('Copied.');
    } catch {
      setFeedback('Clipboard unavailable. Select and copy the job name above.');
    }
  }
  return <>
    <p>Use this exact job name in Bambu Studio for <a href={`#request-${attempt.requestId}`}>request {attempt.requestId.slice(0, 8)}</a>:</p>
    <code>{attempt.reference}</code>{' '}
    <button className="button button-small button-outline" type="button" onClick={copy}>Copy job name</button>
    {feedback && <p role="status">{feedback}</p>}
  </>;
}

function Observation({ printer, status, requestedAt }: { printer: Printer; status: PrinterStatus; requestedAt: number }) {
  const { job, connection, slots, external, lastReportAt, activeAttempt } = status;
  const [expired, setExpired] = useState<number>();
  const remaining = activeAttempt?.matchRemainingMs;
  useEffect(() => {
    if (!remaining) return;
    const timer = window.setTimeout(() => setExpired(requestedAt), remaining - (Date.now() - requestedAt));
    return () => window.clearTimeout(timer);
  }, [remaining, requestedAt]);
  const matched = remaining && expired !== requestedAt;
  return <section className="printer-observation">
    <h3>{printer.name}</h3>
    <p><strong>X1 Carbon · {connectionLabel[connection]}</strong>
      {lastReportAt && <> · Last report <time dateTime={lastReportAt}>{new Date(lastReportAt).toLocaleString()}</time></>}
    </p>
    <p>Queue assignments: {printer.available ? 'available' : 'unavailable'}. Reports don’t change assignments or offered colors.</p>
    {activeAttempt && <StudioReference key={activeAttempt.reference} attempt={activeAttempt} />}
    {connection === 'receiving' && <>
      <p>{activeAttempt && <strong>{matched ? 'Matched this attempt. ' : 'No confirmed match. Printer only: '}</strong>}
        Job: {job.state?.toLowerCase().replaceAll('_', ' ') ?? 'unknown'}
        {job.progressPercent !== null && ` · ${job.progressPercent}%`}</p>
      {slots.length ? <ul aria-label={`${printer.name} AMS slots`}>
        {slots.map(item => <li key={`${item.unit}-${item.slot}`}>
          <strong>AMS {item.unit} · Slot {item.slot}</strong>
          {item.state === 'loaded' ? <>
            <Spool {...item} />
            <span>{item.estimatedPercent === null ? 'Amount unknown' : `Est. ${item.estimatedPercent}% left`}</span>
          </> : <span className="slot-state">{item.state}</span>}
        </li>)}
      </ul> : <p>No AMS slots reported.</p>}
      <p>External spool: {external ? <Spool {...external} /> : 'unknown'}. Presence and amount aren’t verified.</p>
    </>}
    {connection !== 'receiving' &&
      <p>Current job and filament details are unavailable.</p>}
  </section>;
}

export function usePrinterReports() {
  const [snapshot, setSnapshot] = useState<{ printers: PrinterStatus[]; requestedAt: number }>();
  const [error, setError] = useState('');
  useEffect(() => {
    let controller: AbortController;
    let timer: number;
    function offline() {
      controller.abort();
      window.clearTimeout(timer);
      setError('You’re offline.');
    }
    function online() {
      window.clearTimeout(timer);
      void refresh();
    }
    window.addEventListener('offline', offline);
    window.addEventListener('online', online);
    async function refresh() {
      controller?.abort();
      controller = new AbortController();
      const { signal } = controller;
      try {
        const requestedAt = Date.now();
        const result = await apiRequest<{ printers: PrinterStatus[] }>('/api/printer-status', {
          signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
        });
        if (signal.aborted) return;
        const elapsed = Date.now() - requestedAt;
        for (const { activeAttempt } of result.printers) {
          if (activeAttempt?.matchRemainingMs && activeAttempt.matchRemainingMs <= elapsed) activeAttempt.matchRemainingMs = null;
        }
        setSnapshot({ printers: result.printers, requestedAt });
        setError('');
        if (!result.printers.length) {
          unsubscribe();
          return;
        }
        if (!navigator.onLine) return offline();
      } catch (reason) {
        if (signal.aborted) return;
        setError(errorMessage(reason));
      }
      timer = window.setTimeout(refresh, 15_000);
    }
    function unsubscribe() {
      controller.abort();
      window.clearTimeout(timer);
      window.removeEventListener('offline', offline);
      window.removeEventListener('online', online);
    }
    void refresh();
    return unsubscribe;
  }, []);
  return { snapshot: error ? undefined : snapshot, error };
}

function Reports({ printers }: { printers: Printer[] }) {
  const { snapshot, error } = usePrinterReports();
  if (error) return <p role="alert">Could not load printer reports: {error} Retrying automatically.</p>;
  if (!snapshot) return <p role="status">Loading printer reports…</p>;
  if (!snapshot.printers.length) return <p>Printer monitoring is off.</p>;
  return <>
    {snapshot.printers.map(status => {
      const printer = printers.find(p => p.id === status.printerId);
      return printer && <Observation key={printer.id} printer={printer} status={status} requestedAt={snapshot.requestedAt} />;
    })}
  </>;
}

export function PrinterStatusPanel({ printers, refresh }: { printers: Printer[]; refresh: number }) {
  const [open, setOpen] = useState(false);
  return <details className="operation-panel" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>Printer status and filament</summary>
    {open && <Reports key={refresh} printers={printers} />}
  </details>;
}
