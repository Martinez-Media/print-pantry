import { useId } from 'react';
import type { PrintIntent, PrintPreference, PrintSettings, PrintSwatch } from '@print-pantry/contracts';
import { useResource } from './api.js';

export const defaultIntent: PrintIntent = { quantity: 1, preference: { kind: 'operator' } };

export function preferenceName(pref?: PrintPreference | null, swatch?: PrintSwatch | null) {
  if (pref?.kind === 'special') return pref.description;
  if (pref?.kind === 'swatch') return swatch ? `${swatch.material} · ${swatch.color}` : 'Selected swatch';
  return 'Operator choice';
}

export function usePrintSettings() {
  return useResource<PrintSettings>('/api/print-settings');
}

export function PrintChoices({ value, onChange, settings }: {
  value: PrintIntent; onChange: (value: PrintIntent) => void; settings: ReturnType<typeof usePrintSettings>;
}) {
  const name = useId();
  const choose = (preference: PrintPreference) => onChange({ ...value, preference });
  const swatches = settings.data?.swatches.filter(s => s.available);
  const { preference } = value;
  const chosen = preference.kind === 'swatch' && swatches?.find(s =>
    s.id === preference.swatchId && s.version === preference.swatchVersion);
  return <div className="print-choices">
    <label>Quantity<input type="number" min={1} max={100} step={1} required value={value.quantity || ''}
      onChange={e => onChange({ ...value, quantity: Number(e.target.value) })} /></label>
    <label>Variant or profile notes<input maxLength={500} value={value.variantNote ?? ''}
      onChange={e => onChange({ ...value, variantNote: e.target.value })} placeholder="Optional: size, fit or model profile" /></label>
    <fieldset><legend>Material and color</legend>
      {settings.error && <p role="alert">Could not load the palette: {settings.error} <button className="text-button" type="button" onClick={settings.reload}>Retry palette</button></p>}
      {swatches && preference.kind === 'swatch' && !chosen &&
        <p role="alert">The palette changed. Review and choose your material and color again.</p>}
      <div className="choice-list">
        <label><input type="radio" name={name} required checked={preference.kind === 'operator'} onChange={() => choose({ kind: 'operator' })} />Operator choice</label>
        {swatches?.map(s => <label key={s.id}>
          <input type="radio" name={name} checked={chosen === s} onChange={() => choose({ kind: 'swatch', swatchId: s.id, swatchVersion: s.version })} />
          <span className="swatch-dot" aria-hidden="true" style={{ backgroundColor: s.hex }} />{s.material} · {s.color}
        </label>)}
        <label><input type="radio" name={name} checked={value.preference.kind === 'special'} onChange={() => choose({ kind: 'special', description: '' })} />Special request</label>
      </div>
      {value.preference.kind === 'special' && <label>Describe your material or color<input required maxLength={200} value={value.preference.description}
        onChange={e => choose({ kind: 'special', description: e.target.value })} /></label>}
    </fieldset>
  </div>;
}
