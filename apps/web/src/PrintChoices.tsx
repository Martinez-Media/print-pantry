import { useId } from 'react';
import type { PrintIntent, PrintPreference, PrintSettings, PrintSwatch } from '@print-pantry/contracts';
import { useResource } from './api.js';

export const defaultIntent: PrintIntent = { quantity: 1, preference: { kind: 'operator' } };

export function preferenceName(pref?: PrintPreference | null, swatch?: PrintSwatch | null) {
  if (pref?.kind === 'special') return pref.description;
  if (pref?.kind === 'swatch') return swatch ? `${swatch.material} · ${swatch.color}` : 'Selected swatch';
  return 'Operator choice';
}

export function PrintChoices({ value, onChange }: { value: PrintIntent; onChange: (value: PrintIntent) => void }) {
  const settings = useResource<PrintSettings>('/api/print-settings');
  const name = useId();
  const choose = (preference: PrintPreference) => onChange({ ...value, preference });
  return <div className="print-choices">
    <label>Quantity<input type="number" min={1} max={100} step={1} required value={value.quantity || ''}
      onChange={e => onChange({ ...value, quantity: Number(e.target.value) })} /></label>
    <label>Variant or profile notes<input maxLength={500} value={value.variantNote ?? ''}
      onChange={e => onChange({ ...value, variantNote: e.target.value })} placeholder="Optional: size, fit or model profile" /></label>
    <fieldset><legend>Material and color</legend>
      {settings.error && <p role="alert">Could not load the palette: {settings.error} <button className="text-button" type="button" onClick={settings.reload}>Retry palette</button></p>}
      <div className="choice-list">
        <label><input type="radio" name={name} checked={value.preference.kind === 'operator'} onChange={() => choose({ kind: 'operator' })} />Operator choice</label>
        {settings.data?.swatches.filter(s => s.available).map(s => <label key={s.id}>
          <input type="radio" name={name} checked={value.preference.kind === 'swatch' && value.preference.swatchId === s.id} onChange={() => choose({ kind: 'swatch', swatchId: s.id })} />
          <span className="swatch-dot" aria-hidden="true" style={{ backgroundColor: s.hex }} />{s.material} · {s.color}
        </label>)}
        <label><input type="radio" name={name} checked={value.preference.kind === 'special'} onChange={() => choose({ kind: 'special', description: '' })} />Special request</label>
      </div>
      {value.preference.kind === 'special' && <label>Describe your material or color<input required maxLength={200} value={value.preference.description}
        onChange={e => choose({ kind: 'special', description: e.target.value })} /></label>}
    </fieldset>
  </div>;
}
