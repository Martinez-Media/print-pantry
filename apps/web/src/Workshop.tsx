import { Link } from 'react-router-dom';
import type { PrintSettings } from '@print-pantry/contracts';
import { useResource } from './api.js';
import { connectionLabel, usePrinterReports } from './PrinterStatus.js';
import './workshop.css';

export function Workshop() {
  const settings = useResource<PrintSettings>('/api/print-settings');
  const { snapshot, error } = usePrinterReports();
  return <main className="content-wrap workshop">
    <Link to="/queue">Back to queue</Link>
    <h1>Workshop status</h1>
    {settings.error && <p role="alert">{settings.error} <button onClick={settings.reload}>Retry</button></p>}
    {error ? <p role="alert">Reports unavailable. Retrying automatically. {error}</p>
      : !snapshot ? <p role="status">Waiting for printer reports…</p>
      : !snapshot.printers.length ? <p>No printers are monitored. <Link to="/settings/printers">View printers</Link></p>
      : snapshot.printers.map(report => <section key={report.printerId}>
        <h2>{settings.data?.printers.find(p => p.id === report.printerId)?.name ?? 'Monitored printer'}</h2>
        <p>{connectionLabel[report.connection]}{report.lastReportAt && <> · Last report <time dateTime={report.lastReportAt}>
          {new Date(report.lastReportAt).toLocaleString()}</time></>}</p>
        {report.connection === 'receiving' ? <>
          <p className="workshop-progress">{report.job.state?.toLowerCase().replaceAll('_', ' ') ?? 'Job unknown'}
            {report.job.progressPercent !== null && ` · ${report.job.progressPercent}%`}</p>
          {report.job.progressPercent !== null && <progress aria-label="Print progress" max="100" value={report.job.progressPercent} />}
          <ul>{report.slots.map(slot => <li key={`${slot.unit}-${slot.slot}`}>
            <strong>AMS {slot.unit} · Slot {slot.slot}</strong>
            {slot.state === 'loaded' ? <span><span className="swatch-dot" style={{ backgroundColor: slot.color ?? 'transparent' }} />
              {slot.material ?? 'Unknown material'} · {slot.color ?? 'Unknown color'}
              {slot.estimatedPercent !== null && ` · ~${slot.estimatedPercent}% left`}</span> : slot.state}
          </li>)}</ul>
        </> : <p>Current progress and loaded colors are unavailable.</p>}
      </section>)}
  </main>;
}
