import { useState } from 'react';
import { Check, RotateCcw } from 'lucide-react';
import type { CatalogFile, ModelColor, ModelColorChoice, PrintSettings } from '@print-pantry/contracts';
import './model-palette.css';

export type ColorEdit = { choice: ModelColorChoice; label: string; hex: string; description: string };
export type ModelPaletteState = {
  edits: ColorEdit[];
  swatches: PrintSettings['swatches'];
  defaultHex?: string;
  busy: boolean;
  change: (version: string, slot?: number, edit?: ColorEdit) => void;
};

export function ModelPalette({ palette, file, state, hexes }: {
  palette: ModelColor[]; file: CatalogFile; state: ModelPaletteState; hexes: string[];
}) {
  const [slot, setSlot] = useState(0);
  const part = palette[slot];
  const versionId = file.versionId!;
  const edits = state.edits.filter(edit => edit.choice.versionId === versionId);
  const current = edits.find(edit => edit.choice.slot === slot);
  const target = { assetId: file.id, versionId, slot };
  const custom = current?.choice.kind === 'custom';
  return <fieldset className="model-palette" disabled={state.busy}>
    <legend>Model colors</legend>
    <div className="model-slots">
      {palette.map(({ label }, index) => <button key={index} type="button" aria-pressed={slot === index}
        onClick={() => setSlot(index)}>
        <span className="swatch-dot" style={{ backgroundColor: hexes[index] }} aria-hidden />
        {label}
      </button>)}
    </div>
    <div className="model-inks" aria-label={`Choose color for ${part.label}`} role="group">
      <button type="button" className="original-ink" aria-pressed={!current} onClick={() => state.change(versionId, slot)}>
        <span className="swatch-dot" style={{ backgroundColor: state.defaultHex ?? part.hex }} aria-hidden />
        {state.defaultHex ? 'Default' : 'Original'}
      </button>
      {state.swatches.filter(s => s.available).map(s => {
        const selected = current?.choice.kind === 'swatch' && current.choice.swatchId === s.id && current.choice.swatchVersion === s.version;
        const description = `${s.material} · ${s.color}`;
        return <button type="button" key={s.id} aria-label={description} title={description} aria-pressed={selected}
          onClick={() => state.change(versionId, slot, { label: part.label, hex: s.hex, description,
            choice: { ...target, kind: 'swatch', swatchId: s.id, swatchVersion: s.version } })}>
          <span className="swatch-dot" style={{ backgroundColor: s.hex }} aria-hidden />
          {selected && <Check size={16} aria-hidden />}
        </button>;
      })}
      <label className="custom-ink">
        <input type="color" aria-label={`Custom color for ${part.label}`} value={hexes[slot]} onChange={event => {
          const hex = event.target.value.toUpperCase();
          state.change(versionId, slot, { label: part.label, hex, description: `Special request ${hex}`, choice: { ...target, kind: 'custom', hex } });
        }} />
        Custom
      </label>
    </div>
    <div className="model-color-status">
      <span aria-live="polite">{part.label}: {current?.description ?? (state.defaultHex ? 'Request default' : 'Original')}
        {!custom && ` ${hexes[slot].toUpperCase()}`}</span>
      <button type="button" className="text-button" disabled={!edits.length} onClick={() => state.change(versionId)}>
        <RotateCcw size={14} aria-hidden />Reset colors
      </button>
    </div>
  </fieldset>;
}
