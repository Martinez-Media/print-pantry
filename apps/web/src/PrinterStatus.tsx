import { useEffect, useState } from 'react';
import type { Printer, PrinterStatus, SpoolDetails } from '@print-pantry/contracts';
import { apiRequest, errorMessage } from './api.js';
import './printer-status.css';

const connectionLabel = {
  disconnected: 'Disconnected', waiting: 'Waiting for a report', receiving: 'Receiving reports', stale: 'Stale report',
};

function Spool({ material, color }: SpoolDetails) {
  return <span className="spool-details">{material ?? 'Unknown material'}
    {color ? <><span className="swatch-dot" aria-hidden="true" style={{ backgroundColor: color }} />{color}</> : ' · Unknown color'}
  </span>;
}

function Observation({ printer, status }: { printer: Printer; status: PrinterStatus }) {
  const { job, connection, slots, external, lastReportAt } = status;
  return <section className="printer-observation">
    <h3>{printer.name}</h3>
    <p><strong>X1 Carbon · {connectionLabel[connection]}</strong>
      {lastReportAt && <> · Last report <time dateTime={lastReportAt}>{new Date(lastReportAt).toLocaleString()}</time></>}
    </p>
    {connection === 'receiving' && <>
      <p>Job: {job.state?.toLowerCase().replaceAll('_', ' ') ?? 'unknown'}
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
    {(connection === 'stale' || connection === 'disconnected') &&
      <p>Current job and filament details are unavailable.</p>}
  </section>;
}

function Reports({ printers }: { printers: Printer[] }) {
  const [statuses, setStatuses] = useState<PrinterStatus[]>();
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    let timer: number;
    async function refresh() {
      try {
        const result = await apiRequest<{ printers: PrinterStatus[] }>('/api/printer-status', {
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]),
        });
        if (controller.signal.aborted) return;
        setStatuses(result.printers);
        setError('');
        if (!result.printers.length) return;
      } catch (reason) {
        if (controller.signal.aborted) return;
        setError(errorMessage(reason));
      }
      timer = window.setTimeout(refresh, 15_000);
    }
    void refresh();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, []);
  if (error) return <p role="alert">Could not load printer reports: {error} Retrying automatically.</p>;
  if (!statuses) return <p role="status">Loading printer reports…</p>;
  if (!statuses.length) return <p>Printer monitoring is off. Manage printers and colors in Printers and palette.</p>;
  return <>
    <p>Read only. Reports don’t change the queue, printer availability or palette.</p>
    {statuses.map(status => {
      const printer = printers.find(p => p.id === status.printerId);
      return printer && <Observation key={printer.id} printer={printer} status={status} />;
    })}
  </>;
}

export function PrinterStatusPanel({ printers }: { printers: Printer[] }) {
  const [open, setOpen] = useState(false);
  return <details className="operation-panel" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>Printer status and filament</summary>
    {open && <Reports printers={printers} />}
  </details>;
}
