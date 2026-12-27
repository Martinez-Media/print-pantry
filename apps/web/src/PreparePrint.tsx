import { useId, useLayoutEffect, useRef, useState } from 'react';
import { Download, RefreshCw, SlidersHorizontal } from 'lucide-react';
import { detailNames, type PrintPreparation, type PrintRequestSummary } from '@print-pantry/contracts';
import { ApiError, errorMessage, safeSameOriginUrl, useResource } from './api.js';
import './prepare-print.css';

const layers = new Map([
  [0.2, [0.06, 0.08, 0.1]],
  [0.4, [0.08, 0.12, 0.16, 0.2, 0.24, 0.28]],
]);

function defaultHeight(preparation: PrintPreparation, nozzle: number) {
  if (nozzle === preparation.nozzle && layers.get(nozzle)?.includes(preparation.layerHeight)) return preparation.layerHeight;
  return nozzle === 0.2 ? 0.08 : 0.2;
}

async function downloadProject(path: string, preparation: PrintPreparation, nozzle: number, layerHeight: number, colors: string[], signal: AbortSignal) {
  const response = await fetch(path, {
    method: 'POST', credentials: 'same-origin', mode: 'same-origin', redirect: 'error', signal,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ revision: preparation.revision, nozzle, layerHeight, confirm: true, ...(colors.length && { colors }) }),
  });
  if (!response.ok) {
    const detail = await response.json().catch(() => null);
    throw new ApiError(detail?.message || detail?.error || `Download failed (HTTP ${response.status}).`, response.status);
  }
  const disposition = response.headers.get('Content-Disposition') ?? '';
  const file = await response.blob();
  if (signal.aborted) return;
  if (!file.size || !/^attachment\b/i.test(disposition) || /^(text\/|application\/json)/i.test(file.type)) {
    throw new Error('The server did not return a 3MF file. Refresh and try again.');
  }
  const name = disposition.match(/filename="?([^";]+\.3mf)"?/i)?.[1] ?? `${preparation.jobName}.3mf`;
  const link = document.createElement('a');
  link.download = name.replace(/[/\\]/g, '-');
  link.href = URL.createObjectURL(file);
  document.body.append(link);
  try { link.click(); }
  finally {
    link.remove();
    window.setTimeout(URL.revokeObjectURL, 1000, link.href);
  }
}

function PreparationReview({ request }: { request: PrintRequestSummary }) {
  const path = `/api/requests/${encodeURIComponent(request.id)}/preparation`;
  const { data, error, reload } = useResource<PrintPreparation>(path);
  const [settings, setSettings] = useState<{ nozzle: number; layerHeight: number }>();
  const [issue, setIssue] = useState<{ message: string; blocked: boolean }>();
  const [busy, setBusy] = useState(false);
  const [choices, setChoices] = useState<Record<string, string>>({});
  const download = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => download.current?.abort(), []);

  const preparation = data?.printer.id === request.printer?.id && !issue?.blocked ? data : undefined;
  const nozzle = settings?.nozzle ?? (preparation && layers.has(preparation.nozzle) ? preparation.nozzle : 0.4);
  const layerHeight = settings?.layerHeight ?? (preparation && defaultHeight(preparation, nozzle));
  const loading = !data && !error;
  const colors = preparation?.files.flatMap(f => f.slots.filter(s => s.needsColor).map(s => choices[`${f.assetId}:${s.slot}`])) ?? [];
  const message = issue?.message || error || (data && !preparation && 'The printer assignment changed. Refresh the queue before preparing this print.');

  async function exportFile() {
    if (download.current || !preparation?.canExport || !layerHeight || !layers.get(nozzle)?.includes(layerHeight)) return;
    const controller = new AbortController();
    download.current = controller;
    setBusy(true);
    setIssue(undefined);
    try {
      await downloadProject(path, preparation, nozzle, layerHeight, colors, controller.signal);
    } catch (reason) {
      if (controller.signal.aborted) return;
      const status = reason instanceof ApiError ? reason.status : undefined;
      if (status === 401 || status === 403) {
        setIssue({ blocked: true, message: 'Sign in with an operator account, then refresh to review this print.' });
      } else if (status === 409 || status === 410 || status === 412) {
        setIssue({ blocked: true, message: 'Print details changed. Refresh and review the settings and filament again.' });
      } else {
        setIssue({ blocked: false, message: `Could not download the 3MF: ${errorMessage(reason)}` });
      }
    } finally {
      download.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  return <div className="prepare-review request-form">
    <div className="prepare-heading">
      {preparation ? <div>
        <h4>{preparation.jobName}</h4>
        {preparation.printer.name} · {request.quantity} {request.quantity === 1 ? 'copy' : 'copies'} · Detail: {detailNames[preparation.detail]}
      </div> : loading ? <span role="status">Checking print settings and filament…</span> : <strong>Print preparation</strong>}
      <button type="button" className="button button-outline" disabled={busy || loading} onClick={() => {
        setIssue(undefined); setSettings(undefined); setChoices({}); reload();
      }}><RefreshCw size={16} aria-hidden />Refresh preparation</button>
    </div>
    {preparation && <>
      <fieldset className="prepare-settings" disabled={busy}>
        <legend className="sr-only">Print settings</legend>
        <label>Nozzle<select aria-label="Nozzle" value={nozzle} onChange={event => {
          const next = Number(event.target.value);
          setSettings({ nozzle: next, layerHeight: defaultHeight(preparation, next) });
        }}>
          {[...layers.keys()].map(size => <option key={size} value={size}>{size} mm</option>)}
        </select></label>
        <label>Layer height<select aria-label="Layer height" value={layerHeight}
          onChange={event => setSettings({ nozzle, layerHeight: Number(event.target.value) })}>
          {layers.get(nozzle)?.map(height => <option key={height} value={height}>{height.toFixed(2)} mm</option>)}
        </select></label>
      </fieldset>
      <div>
        <strong>Suggested AMS slots</strong>
        {!preparation.files.length && <p className="source-warning">No filament suggestions. Choose the filament in Studio.</p>}
        {preparation.files.map(file => <div key={file.assetId} className="prepare-file">
          <strong>{file.name}</strong>
          {file.slots.length ? <ul aria-label={`Filament for ${file.name}`}>
            {file.slots.map(({ slot, label, hex, material, ams, needsColor }) => needsColor ? <li key={slot}>
              <div className="operator-color">
                <label>{label} · {material} · Choose a color
                  <input type="color" disabled={busy} value={choices[`${file.assetId}:${slot}`] ?? hex}
                    onChange={e => setChoices({ ...choices, [`${file.assetId}:${slot}`]: e.target.value })} />
                </label>
                {choices[`${file.assetId}:${slot}`] ?? <button className="text-button" type="button" disabled={busy}
                  onClick={() => setChoices({ ...choices, [`${file.assetId}:${slot}`]: hex })}>Use example {hex}</button>}
              </div>
            </li> : <li key={slot}>
              <span className="swatch-dot" style={{ backgroundColor: hex }} aria-hidden />
              <span>{label} · {material || 'Choose material in Studio'} · {hex}</span>
              {ams ? <strong>AMS {ams.unit} · Slot {ams.slot}</strong>
                : <strong className="source-warning">No match. Choose a spool in Studio.</strong>}
            </li>)}
          </ul> : <p className="source-warning">Choose the filament in Studio.</p>}
        </div>)}
      </div>
      {!!preparation.warnings.length && <ul className="source-warning">
        {preparation.warnings.map((warning, index) => <li key={index}>{warning}</li>)}
      </ul>}
      {preparation.canExport
        ? <p>Review the nozzle, filament and quantity in Bambu Studio before slicing. Recheck supports and purge volumes. Downloading won’t start a print.</p>
        : <p className="source-warning">A prepared 3MF isn’t available. Use the original files in Bambu Studio instead.</p>}
    </>}
    {message && <p role="alert" className="source-warning">{message}</p>}
    {preparation && <>
      <button type="button" className="button button-primary" disabled={busy || !preparation.canExport || colors.some(c => !c)}
        onClick={() => void exportFile()}>
        <Download size={16} aria-hidden />{busy ? 'Preparing 3MF…' : 'Download prepared 3MF'}
      </button>
      <ul className="request-source-list" aria-label="Original files">
        {request.selected.map(file => {
          const url = file.available && safeSameOriginUrl(file.downloadUrl);
          return <li key={file.assetId}>
            <span>{file.relativePath || file.name} × {file.count ?? 1} per copy</span>
            {url ? <a href={url} download aria-label={`Download original ${file.name}`}>Download original</a>
              : <small>Original unavailable</small>}
          </li>;
        })}
      </ul>
    </>}
  </div>;
}

export function PreparePrint({ request }: { request: PrintRequestSummary }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return <>
    <div className="job-tools">
      <button type="button" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
        <SlidersHorizontal size={16} aria-hidden />Prepare print
      </button>
    </div>
    <div id={id} className="job-panel" hidden={!open}>
      {open && <PreparationReview key={`${request.id}:${request.printer?.id}:${request.updatedAt}`} request={request} />}
    </div>
  </>;
}
