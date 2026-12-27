import { useId, useState } from 'react';
import { Minus, Plus } from 'lucide-react';
import type { PrintIntent, PrintPreference, PrintSettings, PrintSwatch } from '@print-pantry/contracts';
import { detailNames, printDetails } from '@print-pantry/contracts';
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

export function chosenSwatch(preference: PrintPreference, settings?: PrintSettings) {
  return preference.kind === 'swatch' ? settings?.swatches.find(s =>
    s.available && s.id === preference.swatchId && s.version === preference.swatchVersion) : undefined;
}

export function PrintChoices({ value, onChange, settings, hasModelColors, configureModel, showDetail }: {
  configureModel?: boolean; showDetail?: boolean;
  hasModelColors?: boolean;
  value: PrintIntent; onChange: (value: PrintIntent) => void; settings: ReturnType<typeof usePrintSettings>;
}) {
  const name = useId();
  const [expanded, setExpanded] = useState(false);
  const choose = (preference: PrintPreference) => onChange({ ...value, preference });
  const swatches = settings.data?.swatches.filter(s => s.available) ?? [];
  const { preference } = value;
  const chosen = chosenSwatch(preference, settings.data);
  const stale = settings.data && preference.kind === 'swatch' && !chosen;
  const compact = swatches.length > 4 && !stale;
  const visible = compact && !expanded ? chosen ? [chosen] : [] : swatches;
  const quantity = <input id={`${name}-quantity`} type="number" min={1} max={100} step={1} required value={value.quantity || ''}
    onChange={e => onChange({ ...value, quantity: Number(e.target.value) })} />;
  return <div className="print-choices">
    {showDetail ? <div className="print-quantity">
      <label htmlFor={`${name}-quantity`}>Quantity</label>
      <div>
        <button type="button" aria-label="Decrease quantity" disabled={value.quantity <= 1}
          onClick={() => onChange({ ...value, quantity: Math.min(100, Math.ceil(value.quantity) - 1) })}><Minus size={16} aria-hidden /></button>
        {quantity}
        <button type="button" aria-label="Increase quantity" disabled={value.quantity >= 100}
          onClick={() => onChange({ ...value, quantity: Math.max(1, Math.floor(value.quantity) + 1) })}><Plus size={16} aria-hidden /></button>
      </div>
    </div> : <label>Quantity{quantity}</label>}
    {showDetail && <fieldset className="detail-level" aria-describedby={`${name}-hint`}>
      <legend>Detail</legend>
      <div>{printDetails.map(detail => <label key={detail}>
        <input type="radio" className="sr-only" name={`${name}-detail`} value={detail} checked={(value.detail ?? 'operator') === detail}
          onChange={() => onChange({ ...value, detail })} />
        {detail === 'operator' ? 'Auto' : detailNames[detail]}
      </label>)}</div>
    </fieldset>}
    {showDetail && <p id={`${name}-hint`} className="detail-hint">{({
      operator: 'We’ll pick a finish that suits the design.', standard: 'Good for everyday items. Prints faster.',
      fine: 'Smoother curves and sharper details. Takes longer.', ultra: 'For miniatures and tiny lettering. Takes the longest.',
    })[value.detail ?? 'operator']}</p>}
    {(!configureModel || value.variantNote) && <label>Variant or profile (optional)<input maxLength={500} value={value.variantNote ?? ''}
      onChange={e => onChange({ ...value, variantNote: e.target.value })} /></label>}
    {!configureModel && <fieldset><legend>{hasModelColors ? 'Default material and color' : 'Material and color'}</legend>
      {settings.error && <p role="alert">Could not load the palette: {settings.error} <button className="text-button" type="button" onClick={settings.reload}>Retry palette</button></p>}
      {stale &&
        <p role="alert">The palette changed. Review and choose your material and color again.</p>}
      {compact && <button type="button" className="palette-toggle text-button" aria-expanded={expanded}
        aria-controls={`${name}-choices`} onClick={() => setExpanded(!expanded)}>
        {expanded ? 'Show fewer colors' : `Show all ${swatches.length} colors`}
      </button>}
      <div className="choice-list" id={`${name}-choices`}>
        <label><input type="radio" name={name} required checked={preference.kind === 'operator'} onChange={() => choose({ kind: 'operator' })} />Operator choice</label>
        {visible.map(s => <label key={s.id} title={s.hex}>
          <input type="radio" name={name} checked={chosen === s} onChange={() => choose({ kind: 'swatch', swatchId: s.id, swatchVersion: s.version })} />
          <span className="swatch-dot" aria-hidden="true" style={{ backgroundColor: s.hex }} />
          <span>{s.material} · {s.color}{swatches.length > 4 && <small className="palette-hex">{s.hex}</small>}</span>
        </label>)}
        <label><input type="radio" name={name} checked={value.preference.kind === 'special'} onChange={() => choose({ kind: 'special', description: '' })} />Special request</label>
      </div>
      {value.preference.kind === 'special' && <label>Describe your material or color<input required maxLength={200} value={value.preference.description}
        onChange={e => choose({ kind: 'special', description: e.target.value })} /></label>}
    </fieldset>}
  </div>;
}
