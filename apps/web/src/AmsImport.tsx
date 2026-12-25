import { useState } from 'react';
import type { AmsSwatch, Printer, PrinterStatus, PrintSettings } from '@print-pantry/contracts';
import { ApiError, apiRequest, errorMessage } from './api.js';

const shades = {
  Black: '171717', Charcoal: '474747', Gray: '97999b', Silver: 'c6c6c6', White: 'ffffff',
  Cream: 'f5ecd3', Tan: 'd3b795', Brown: '784c35', Chocolate: '432922', Red: 'df2424',
  Burgundy: '800035', Pink: 'eca5cd', Magenta: 'cc2582', Orange: 'f58335', Yellow: 'f7d64a',
  Lime: 'a6d337', Green: '399556', Mint: '74c49c', Teal: '008783', Cyan: '35c4e4',
  'Sky blue': '60b8e3', Blue: '0067bf', Navy: '092f56', Purple: '7a41a8', Lavender: 'ad91da',
};

// The printer reports RGB, not the manufacturer's color name.
function suggestedName(hex: string) {
  const distance = (rgb: string) => [0, 2, 4].reduce((d, i) =>
    d + (parseInt(rgb.slice(i, i + 2), 16) - parseInt(hex.slice(i + 1, i + 3), 16)) ** 2, 0);
  return Object.entries(shades).sort((a, b) => distance(a[1]) - distance(b[1]))[0][0];
}

function choices(report: PrinterStatus, settings: PrintSettings) {
  const seen = new Map(settings.swatches.map(s => [`${s.material}:${s.hex}`.toLowerCase(),
    `Already saved as ${s.material} · ${s.color} · ${s.hex} (${s.available ? 'offered' : 'hidden'})`]));
  const names = new Set(settings.swatches.map(s => `${s.material}:${s.color}`.toLowerCase()));
  return report.slots.map(({ unit, slot, material, color: hex, state }) => {
    const label = `AMS ${unit} · Slot ${slot}`;
    if (state !== 'loaded' || !material || !hex) {
      return { label, reason: state === 'loaded' ? 'Missing material or color' : state, swatch: null };
    }
    const key = `${material}:${hex}`.toLowerCase();
    const reason = seen.get(key);
    if (reason) return { label, reason, swatch: null };
    seen.set(key, `Same as ${label}`);
    const shade = suggestedName(hex);
    let color = shade;
    for (let n = 2; names.has(`${material}:${color}`.toLowerCase()); n++) color = `${shade} ${n}`;
    names.add(`${material}:${color}`.toLowerCase());
    return { label, swatch: { unit, slot, material, hex, color, available: false } };
  });
}

type Props = {
  printers: Printer[];
  reports?: PrinterStatus[];
  report?: PrinterStatus;
  settings: PrintSettings;
  select: (id: string) => void;
  close: () => void;
  reload: () => void;
};

export function AmsImport({ printers, reports, report, settings, select, close, reload }: Props) {
  const [review, setReview] = useState<{ revision: number; rows: ReturnType<typeof choices> }>();
  const [selected, setSelected] = useState<AmsSwatch[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const live = report?.connection === 'receiving';
  const rows = review?.rows ?? (live ? choices(report, settings) : []);
  const available = rows.flatMap(row => row.swatch ? [row.swatch] : []);
  const changed = review && (review.revision !== settings.revision || !live || selected.some(s =>
    !report.slots.some(t => t.unit === s.unit && t.slot === s.slot && t.state === 'loaded' && t.material === s.material && t.color === s.hex)));
  function update(next: AmsSwatch[]) {
    setReview(next.length ? { revision: review?.revision ?? settings.revision, rows } : undefined);
    setSelected(next);
    setError('');
    setMessage('');
  }
  async function save() {
    if (!report || !review || changed || busy || !selected.length) return;
    setBusy(true);
    setError('');
    try {
      await apiRequest(`/api/printers/${report.printerId}/swatches`, {
        method: 'POST', body: JSON.stringify({ expectedRevision: review.revision, swatches: selected }),
      });
      update([]);
      setMessage(`Added ${selected.length} ${selected.length === 1 ? 'swatch' : 'swatches'}. ${selected.filter(s => s.available).length} available for requests.`);
      reload();
    } catch (reason) {
      setError(reason instanceof ApiError ? errorMessage(reason) : 'Could not confirm the import. Check your saved swatches before retrying.');
      reload();
    } finally { setBusy(false); }
  }
  return <section className="ams-import" aria-label="Import from AMS">
    <div className="settings-row"><h3>Import from AMS</h3>
      <button className="button button-quiet" type="button" onClick={close} disabled={busy}>Close</button></div>
    {!reports ? <p>Waiting for printer reports…</p> : !reports.length ? <p>Printer monitoring is off. You can still add swatches manually.</p> :
      <label>Printer <select value={report?.printerId ?? ''} disabled={busy} onChange={e => select(e.target.value)}>
        <option value="" disabled>Choose a printer</option>
        {reports.map(p => <option key={p.printerId} value={p.printerId}>{printers.find(t => t.id === p.printerId)?.name ?? 'Unknown printer'}</option>)}
      </select></label>}
    {report && !live && <p role="status">No current AMS report. Check the printer connection or add a swatch manually below.</p>}
    {live && !available.length && <p>No new colors to import.</p>}
    {rows.some(r => !r.swatch) && <details><summary>Skipped slots ({rows.length - available.length})</summary>
      <ul>{rows.map(r => !r.swatch && <li key={r.label}>{r.label}: {r.reason}</li>)}</ul></details>}
    {available.length > 0 && <form onSubmit={e => { e.preventDefault(); void save(); }}>
      <p>Color names are estimates. Save the loaded colors you want to keep. New colors stay hidden unless you offer them for requests.</p>
      <div className="settings-actions">
        <button type="button" className="button button-outline" disabled={busy} onClick={() => update(selected.length === available.length
          ? [] : available.map(s => selected.find(t => t.unit === s.unit && t.slot === s.slot) ?? s))}>
          {selected.length === available.length ? 'Clear selection' : `Select all ${available.length}`}</button>
        <label><input type="checkbox" disabled={busy || !selected.length} checked={selected.length > 0 && selected.every(s => s.available)}
          onChange={e => update(selected.map(s => ({ ...s, available: e.target.checked })))} /> Offer all selected colors</label>
      </div>
      {rows.map(({ label, swatch }) => {
        if (!swatch) return null;
        const choice = selected.find(s => s.unit === swatch.unit && s.slot === swatch.slot);
        const edit = (patch: Partial<Pick<AmsSwatch, 'available' | 'color'>>) =>
          update(selected.map(s => s === choice ? { ...s, ...patch } : s));
        return <div key={label} className="ams-choice" role="group" aria-label={label}>
          <label><input type="checkbox" checked={!!choice} disabled={busy} onChange={() =>
            update(choice ? selected.filter(s => s !== choice) : [...selected, swatch])} />
            <span className="swatch-dot" style={{ backgroundColor: swatch.hex }} />
            <span>{swatch.material} · {choice?.color || swatch.color} · {swatch.hex}<small>{label}</small></span>
          </label>
          <label><span className="sr-only">Color name for {label}</span>
            <input type="text" required pattern=".*\S.*" maxLength={100} disabled={busy || !choice}
              value={choice?.color ?? swatch.color} onChange={e => edit({ color: e.target.value })} /></label>
          <label><input type="checkbox" disabled={busy || !choice} checked={choice?.available ?? false}
            onChange={e => edit({ available: e.target.checked })} /> Available for requests</label>
        </div>;
      })}
      {changed && <p role="alert">The printer or palette changed. <button type="button" onClick={() => update([])}>Review current slots</button></p>}
      <button type="submit" className="button button-primary" disabled={busy || !selected.length || !!changed}>
        {busy ? 'Importing…' : `Import ${selected.length} ${selected.length === 1 ? 'swatch' : 'swatches'}`}</button>
    </form>}
    {error && <p role="alert" className="notice notice-error">{error}</p>}
    {message && <p role="status" className="notice notice-success">{message}</p>}
  </section>;
}
