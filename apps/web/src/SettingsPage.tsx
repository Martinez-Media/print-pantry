import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { LibraryBig, Palette, Printer as PrinterIcon, Sparkles, Users } from 'lucide-react';
import type { Printer, PrinterStatus, PrintSettings } from '@print-pantry/contracts';
import { ApiError, apiRequest, errorMessage } from './api.js';
import { AiSettings } from './AiSettings.js';
import { LibraryManagement } from './LibraryManagement.js';
import { FarmEntry } from './PrintOperations.js';
import { usePrinterReports } from './PrinterStatus.js';
import { AmsImport } from './AmsImport.js';
import { UserSettings } from './UserSettings.js';
import './settings.css';

const sections = {
  printers: { name: 'Printers', path: '/settings/printers', icon: PrinterIcon },
  materials: { name: 'Materials & colors', path: '/settings/materials', icon: Palette },
  management: { name: 'Library', path: '/settings/library', icon: LibraryBig },
  'ai-settings': { name: 'AI', path: '/settings/ai', icon: Sparkles },
  users: { name: 'Users', path: '/settings/users', icon: Users },
};

export function SettingsPage({ section }: { section: keyof typeof sections }) {
  return <main className="content-wrap settings-page">
    <h1>Settings</h1>
    <div className="settings-layout">
      <nav aria-label="Settings sections">
        {Object.entries(sections).map(([key, { name, path, icon: Icon }]) =>
          <Link key={key} to={path} aria-current={section === key ? 'page' : undefined}><Icon size={18} aria-hidden />{name}</Link>)}
      </nav>
      <div className="settings-content">
        {section === 'users' ? <UserSettings /> :
          section === 'ai-settings' ? <AiSettings request={apiRequest} /> :
          section === 'management' ? <LibraryManagement request={apiRequest} /> : <PrintConfiguration section={section} />}
      </div>
    </div>
  </main>;
}

function PrinterEntry({ printer, report, revision, reload, loading }: {
  printer: Printer; report?: PrinterStatus; revision: number; reload: () => void; loading: boolean;
}) {
  const [confirm, setConfirm] = useState<number>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function remove() {
    if (confirm !== revision || busy) return;
    setBusy(true);
    setError('');
    try {
      await apiRequest(`/api/printers/${printer.id}`, { method: 'DELETE', body: JSON.stringify({ expectedRevision: confirm }) });
      reload();
    } catch (reason) {
      setError(errorMessage(reason));
      if (reason instanceof ApiError && reason.currentRevision !== undefined) reload();
    } finally { setConfirm(undefined); setBusy(false); }
  }
  const live = report?.connection === 'receiving';
  const units = [...new Set(report?.slots.map(s => s.unit))];
  return <section className="settings-printer" aria-label={printer.name}>
    <div className="settings-row">
      <h3>{printer.name}</h3><span>{printer.available ? 'Available for jobs' : 'Unavailable for jobs'}</span>
    </div>
    {report && <p className="quiet">X1 Carbon · {live ? 'Connected' : report.connection === 'waiting' ? 'Waiting for a report' :
      report.connection === 'stale' ? 'Report out of date' : 'Disconnected'}
      {live && report.job.state && ` · ${report.job.state.toLowerCase()}`}
      {live && report.job.progressPercent !== null && ` · ${report.job.progressPercent}%`}
      {report.lastReportAt && ` · Last report ${new Date(report.lastReportAt).toLocaleTimeString()}`}</p>}
    {live && units.map(unit => <div className="ams-unit" key={unit}>
      <strong>AMS {unit}</strong>
      {report.slots.filter(s => s.unit === unit).map(s => <div key={s.slot}>
        <span className="swatch-dot" style={{ backgroundColor: s.color ?? 'transparent' }} />
        <span>Slot {s.slot} · {s.state === 'loaded' ? s.material ?? 'Unknown' : s.state}
          <small>{s.state === 'loaded' && <>{s.color ?? 'No color'}{s.estimatedPercent !== null && ` · ~${s.estimatedPercent}%`}</>}</small>
        </span>
      </div>)}
    </div>)}
    <div className="settings-actions">
      {live && units.length > 0 && <Link className="button button-primary" to={`/settings/materials?printer=${printer.id}`}>Import from AMS</Link>}
      <Link className="button button-outline" to="/queue">View queue</Link>
    </div>
    <details><summary>Edit printer</summary>
      <FarmEntry printer={printer} kind="printer" revision={revision} onChanged={reload} />
      {report ? <p className="quiet small-note">To delete this printer, remove it from server monitoring first.</p> :
        confirm === revision ? <div role="group" aria-label="Confirm printer deletion">
          <p>Delete {printer.name} from Print Pantry? Past prints keep their printer name. This won’t affect the physical printer.</p>
          <div className="settings-actions">
            <button className="button delete-printer" disabled={busy || loading} onClick={remove}>Confirm deletion</button>
            <button className="button button-quiet" disabled={busy} onClick={() => setConfirm(undefined)}>Cancel</button>
          </div>
        </div> : <button className="button delete-printer" disabled={loading} onClick={() => { setError(''); setConfirm(revision); }}>Delete printer</button>}
      {error && <p role="alert">{error}</p>}
    </details>
  </section>;
}

function PrintConfiguration({ section }: { section: 'printers' | 'materials' }) {
  const [params, setParams] = useSearchParams();
  const [settings, setSettings] = useState<PrintSettings>();
  const [refresh, setRefresh] = useState(0);
  const [error, setError] = useState('');
  const { snapshot, error: reportError } = usePrinterReports();
  const reload = () => setRefresh(n => n + 1);
  useEffect(() => {
    const controller = new AbortController();
    apiRequest<PrintSettings>('/api/print-settings', { signal: controller.signal }).then(next => {
      if (!controller.signal.aborted) { setSettings(next); setError(''); }
    }).catch(reason => { if (!controller.signal.aborted) setError(errorMessage(reason)); });
    return () => controller.abort();
  }, [refresh]);
  if (error && !settings) return <p role="alert">{error} <button onClick={reload}>Retry</button></p>;
  if (!settings) return <p role="status">Loading settings…</p>;
  const { printers, swatches, revision } = settings;
  const selected = params.get('printer');
  const reports = snapshot?.printers;
  const report = reports?.find(p => p.printerId === selected);
  return <>
    <div className="settings-row">
      <h2>{sections[section].name}</h2>
      {section === 'materials' && selected === null && <button className="button button-primary" onClick={() =>
        setParams({ printer: reports?.[0]?.printerId ?? '' })}>Import from AMS</button>}
    </div>
    {error && <p role="alert">{error} <button onClick={reload}>Retry</button></p>}
    {reportError && <p role="alert">Printer reports unavailable: {reportError}</p>}
    {section === 'printers' ? <>
      {!printers.length && <p>Add a printer to assign it work in the queue.</p>}
      {printers.map(printer => <PrinterEntry key={printer.id} printer={printer} revision={revision} reload={reload}
        report={reports?.find(p => p.printerId === printer.id)} loading={!reports} />)}
      <FarmEntry kind="printer" revision={revision} onChanged={reload} />
    </> : <>
      {selected !== null && <AmsImport key={selected} printers={printers} reports={reports} report={report}
        settings={settings} select={id => setParams({ printer: id }, { replace: true })}
        close={() => setParams({}, { replace: true })} reload={reload} />}
      <details className="new-swatch"><summary>Add a swatch manually</summary>
        <FarmEntry kind="swatch" revision={revision} onChanged={reload} />
      </details>
      <h3>Saved swatches ({swatches.length})</h3>
      {!swatches.length && <p className="quiet">No colors yet. Import loaded filament or add a swatch manually.</p>}
      {swatches.map(s => <details key={s.id} className="saved-swatch">
        <summary><span className="swatch-dot" style={{ backgroundColor: s.hex }} />{s.material} · {s.color}
          <small>{s.available ? 'Available for requests' : 'Hidden from requests'}</small></summary>
        <FarmEntry kind="swatch" swatch={s} revision={revision} onChanged={reload} />
      </details>)}
    </>}
  </>;
}
