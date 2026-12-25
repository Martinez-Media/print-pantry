import { useCallback, useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { LibraryBig, Palette, Printer as PrinterIcon, Sparkles, Users } from 'lucide-react';
import type { Printer, PrinterStatus, PrintSettings } from '@print-pantry/contracts';
import { ApiError, apiRequest, errorMessage } from './api.js';
import { AiSettings } from './AiSettings.js';
import { LibraryManagement } from './LibraryManagement.js';
import { FarmEntry } from './PrintOperations.js';
import { connectionLabel, usePrinterReports } from './PrinterStatus.js';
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

export function SettingsPage({ section, operatorId, pendingCount, onPendingChange }: {
  section: keyof typeof sections; operatorId: string; pendingCount?: number; onPendingChange?: (count: number) => void;
}) {
  const [localCount, setLocalCount] = useState(0);
  const count = pendingCount ?? localCount;
  const updateCount = useCallback((next: number) => {
    setLocalCount(next);
    onPendingChange?.(next);
  }, [onPendingChange]);
  return <main className="content-wrap settings-page">
    <h1>Settings</h1>
    <div className="settings-layout">
      <nav aria-label="Settings sections">
        {Object.entries(sections).map(([key, { name, path, icon: Icon }]) =>
          <Link key={key} to={path} aria-current={section === key ? 'page' : undefined}
            aria-describedby={key === 'users' && count ? 'pending-users' : undefined}>
            <Icon size={18} aria-hidden />{name}
            {key === 'users' && count > 0 && <span className="pending-users" aria-hidden>{count}</span>}
          </Link>)}
        {count > 0 && <span id="pending-users" className="sr-only">{count} pending access {count === 1 ? 'request' : 'requests'}</span>}
      </nav>
      <div className="settings-content">
        {section === 'users' ? <UserSettings onPendingChange={updateCount} /> :
          section === 'ai-settings' ? <AiSettings request={apiRequest} /> :
          section === 'management' ? <LibraryManagement request={apiRequest} operatorId={operatorId} /> : <PrintConfiguration section={section} />}
      </div>
    </div>
  </main>;
}

function PrinterEntry({ printer, report, revision, reload, loading, unavailable, swatches }: {
  printer: Printer; report?: PrinterStatus; revision: number; reload: () => void; loading: boolean;
  unavailable: boolean; swatches: PrintSettings['swatches'];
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
    <div className="settings-row"><h3>{printer.name}</h3></div>
    <dl className="printer-facts">
      <div><dt>Live connection</dt><dd>{report ? connectionLabel[report.connection] :
        unavailable ? 'Reports unavailable' : loading ? 'Checking…' : 'Not monitored'}</dd></div>
      <div><dt>Queue assignments</dt><dd>{printer.available ? 'Available for jobs' : 'Unavailable for jobs'}</dd></div>
    </dl>
    {report && <p className="quiet">X1 Carbon
      {live && report.job.state && ` · ${report.job.state.toLowerCase()}`}
      {live && report.job.progressPercent !== null && ` · ${report.job.progressPercent}%`}
      {report.lastReportAt && ` · Last report ${new Date(report.lastReportAt).toLocaleString()}`}</p>}
    {live && units.length ? <strong>Current AMS slots</strong> :
      <p className="quiet">{live ? 'No AMS slots reported.' : 'Current filament unknown.'} Saved colors stay available as configured.</p>}
    {live && units.map(unit => <div className="ams-unit" key={unit}>
      <strong>AMS {unit}</strong>
      {report.slots.filter(s => s.unit === unit).map(s => {
        const saved = matchingSwatch(swatches, s);
        return <div key={s.slot}>
          <span className="swatch-dot" style={{ backgroundColor: s.state === 'loaded' && s.color || 'transparent' }} />
          <span>Slot {s.slot} · {s.state === 'loaded' ? s.material ?? 'Unknown material' : s.state}
            {s.state === 'loaded' && <small>{saved && `${saved.color} · `}{s.color ?? 'Unknown color'}
              {s.estimatedPercent !== null && ` · ~${s.estimatedPercent}%`}</small>}
          </span>
        </div>;
      })}
    </div>)}
    <div className="settings-actions">
      {live && units.length > 0 ? <Link className="button button-primary" to={`/settings/materials?printer=${printer.id}`}>Import from AMS</Link> :
        <Link className="button button-outline" to="/settings/materials?manual">Add a swatch manually</Link>}
      <Link className="button button-outline" to="/queue">View queue</Link>
    </div>
    <details><summary>Edit printer</summary>
      <FarmEntry printer={printer} kind="printer" revision={revision} onChanged={reload} />
      {loading ? <p className="quiet small-note">Wait for monitoring status before deleting this printer.</p> :
        report ? <p className="quiet small-note">To delete this printer, remove it from server monitoring first.</p> :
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

function matchingSwatch(swatches: PrintSettings['swatches'], slot: PrinterStatus['slots'][number]) {
  if (slot.state !== 'loaded' || !slot.material || !slot.color) return;
  return swatches.find(s => s.material.toLowerCase() === slot.material?.toLowerCase() && s.hex.toLowerCase() === slot.color?.toLowerCase());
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
  const live = reports?.filter(p => p.connection === 'receiving' && p.slots.length);
  const loaded = new Set(live?.flatMap(p => p.slots.map(slot => matchingSwatch(swatches, slot)?.id)).filter(Boolean));
  const manual = params.has('manual') || !!reportError || !!reports && !live?.length;
  return <>
    <div className="settings-row">
      <h2>{sections[section].name}</h2>
      {section === 'materials' && selected === null && !!live?.length && <button className="button button-primary" onClick={() =>
        setParams({ printer: live[0].printerId })}>Import from AMS</button>}
    </div>
    {error && <p role="alert">{error} <button onClick={reload}>Retry</button></p>}
    {reportError && <p role="alert">Printer reports unavailable: {reportError} Retrying automatically.</p>}
    {section === 'printers' ? <>
      <p className="quiet">{printers.length ? 'You control queue assignments. A live connection reports activity but never starts a print or changes availability.' :
        'Add a printer to assign it work in the queue.'}</p>
      {printers.map(printer => <PrinterEntry key={printer.id} printer={printer} revision={revision} reload={reload}
        report={reports?.find(p => p.printerId === printer.id)} loading={!reports} unavailable={!!reportError} swatches={swatches} />)}
      <FarmEntry kind="printer" revision={revision} onChanged={reload} />
    </> : <>
      <p className="palette-summary"><strong>{swatches.length} saved · {swatches.filter(s => s.available).length} offered for requests</strong>
        <small>{live?.length ? `${loaded.size} saved colors currently loaded in reporting AMS units.` :
          reports || reportError ? 'No current AMS slots. Loaded colors are unknown.' : 'Checking AMS slots…'} Printer reports never change which colors people can request.</small></p>
      {selected !== null && <AmsImport key={selected} printers={printers} reports={reports} report={report}
        settings={settings} select={id => setParams({ printer: id }, { replace: true })}
        close={() => setParams({}, { replace: true })} reload={reload} />}
      <details className="new-swatch" open={manual || undefined}><summary>Add a swatch manually</summary>
        <FarmEntry kind="swatch" revision={revision} onChanged={reload} />
      </details>
      <h3>Saved swatches</h3>
      {!swatches.length && <p className="quiet">No saved colors yet.</p>}
      {swatches.map(s => <details key={s.id} className="saved-swatch">
        <summary><span className="swatch-dot" style={{ backgroundColor: s.hex }} />{s.material} · {s.color} · {s.hex}
          <small>{s.available ? 'Offered' : 'Hidden'}{loaded.has(s.id) && ' · Loaded in AMS'}</small></summary>
        <FarmEntry kind="swatch" swatch={s} revision={revision} onChanged={reload} />
      </details>)}
    </>}
  </>;
}
