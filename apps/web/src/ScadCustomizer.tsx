import { useId, useRef, useState } from 'react';
import { Box, Check, Download, RefreshCw, SlidersHorizontal } from 'lucide-react';
import { scadNumberError, type CatalogFile, type ScadCatalog, type ScadField, type ScadGenerator,
  type ScadGuidance, type ScadPreset, type ScadPreview, type ScadValues } from '@print-pantry/contracts';
import { apiRequest, errorMessage } from './api.js';
import './scad.css';

export function generatedFile(name: string, id: string, sourceAccess: boolean): CatalogFile {
  return { id, versionId: id, printVersion: id, name: `${name}.stl`, extension: '.stl', size: 0, fileType: 'mesh',
    available: true, relativePath: null, clientPath: null, variant: null, previewUrl: null,
    geometryUrl: sourceAccess ? `/api/customizations/${id}/geometry` : null,
    downloadUrl: sourceAccess ? `/api/customizations/${id}/download` : null };
}

function Fields({ fields, values, onChange }: {
  fields: ScadField[]; values: ScadValues; onChange: (values: ScadValues) => void;
}) {
  const id = useId();
  return <div className="scad-fields">{[...new Set(fields.map(f => f.group))].map(group =>
    <fieldset key={group}><legend className={group === 'Parameters' ? 'sr-only' : undefined}>{group}</legend>
      {fields.filter(f => f.group === group).map(f => {
        const value = values[f.key] ?? f.defaultValue;
        const set = (next: string | number | boolean) => onChange({ ...values, [f.key]: next });
        const control = `${id}-${f.key}`;
        const error = typeof f.defaultValue === 'number' && scadNumberError(f, value);
        const description = f.hint ? `${control}-hint` : undefined;
        return <div className="scad-input" key={f.key}>
          <label htmlFor={control}>{f.label}{f.unit && ` (${f.unit})`}</label>
          {f.options ? <select id={control} value={String(value)} aria-describedby={description}
            onChange={e => set(f.options![e.target.selectedIndex].value)}>
            {f.options.map(option => <option key={String(option.value)} value={String(option.value)}>{option.label}</option>)}
          </select> : typeof f.defaultValue === 'boolean' ?
            <input id={control} type="checkbox" aria-describedby={description} checked={value === true} onChange={e => set(e.target.checked)} />
            : typeof f.defaultValue === 'number' ? <div className="scad-number">
              {f.min !== undefined && f.max !== undefined && <input type="range" min={f.min} max={f.max}
                step={f.step ?? (f.max - f.min < 1 ? 0.01 : 0.1)} aria-label={`${f.label} slider`}
                aria-describedby={description}
                value={Number(value)} onChange={e => set(e.target.valueAsNumber)} />}
              <input type="number" id={control} min={f.min} max={f.max} step={f.step ?? 'any'} required
                aria-invalid={!!error} aria-describedby={error ? `${control}-error` : description}
                value={typeof value === 'number' ? value : ''} onChange={e => set(e.target.value === '' ? '' : e.target.valueAsNumber)} />
            </div> : <input type="text" id={control} aria-describedby={description} maxLength={f.maxLength ?? 256} value={String(value)}
              onChange={e => set(e.target.value)} />}
          {f.hint && <small id={description}>{f.hint}</small>}
          {error && <small id={`${control}-error`} className="scad-error" role="alert">{error}</small>}
        </div>;
      })}
    </fieldset>)}</div>;
}

function RuleEditor({ generator, path, revision, saved }: {
  generator: ScadGenerator; path: string; revision: string; saved: () => void;
}) {
  const [name, setName] = useState(generator.name);
  const [enabled, setEnabled] = useState(generator.enabled);
  const [exposed, setExposed] = useState(generator.exposed);
  const [presets, setPresets] = useState(generator.presets);
  const [preset, setPreset] = useState<ScadPreset>({ name: '', values: {} });
  const [guidance, setGuidance] = useState<Record<string, ScadGuidance>>(() =>
    Object.fromEntries(generator.fields.map(({ key, unit, hint }) => [key, { key, unit, hint }])));
  function guide(key: string, change: Partial<ScadGuidance>) {
    setGuidance(previous => ({ ...previous, [key]: { ...previous[key], ...change } }));
  }
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const fields = generator.fields.filter(f => exposed.includes(f.key));
  const visible = (values: ScadValues) => Object.fromEntries(fields.map(f => [f.key, values[f.key] ?? f.defaultValue]));
  return <details className="scad-rule">
    <summary>{generator.name} · {generator.enabled ? 'Enabled' : 'Off'}</summary>
    {generator.issue || !generator.fields.length ? <p>{generator.issue ?? 'No supported parameters found in this file.'}</p> :
      <form className="request-form" onSubmit={async event => {
        event.preventDefault();
        setBusy(true);
        setError('');
        try {
          const items = preset.name.trim() ? [...presets, preset] : presets;
          await apiRequest(path, { method: 'PUT', body: JSON.stringify({ revision, id: generator.id, name, enabled,
            guidance: enabled ? fields.map(f => guidance[f.key]).filter(g => g.unit || g.hint) : [],
            exposed: enabled ? exposed : [], presets: enabled ? items.map(p => ({ ...p, values: visible(p.values) })) : [] }) });
          saved();
        } catch (reason) { setError(errorMessage(reason)); }
        finally { setBusy(false); }
      }}>
        <fieldset disabled={busy}>
          <label><input type="checkbox" checked={enabled} onChange={e => setEnabled(e.target.checked)} />Allow customization</label>
          {enabled && <>
            <label>Design name<input value={name} required maxLength={80} onChange={e => setName(e.target.value)} /></label>
            <fieldset className="scad-exposure">
              <legend>Parameters requesters can change</legend>
              {generator.fields.map(f => <label key={f.key}><input type="checkbox" checked={exposed.includes(f.key)}
                onChange={e => setExposed(e.target.checked ? [...exposed, f.key] : exposed.filter(k => k !== f.key))} />
                {f.label} <small>{String(f.defaultValue)}</small></label>)}
            </fieldset>
            {!!fields.length && <div>
              <details className="scad-guidance"><summary>Units and help for requesters</summary>
                {fields.map(f => <fieldset key={f.key}><legend>{f.label}</legend>
                  {typeof f.defaultValue === 'number' && <label>Unit for {f.label}
                    <input type="text" maxLength={12} placeholder="e.g. mm" value={guidance[f.key].unit ?? ''}
                      onChange={e => guide(f.key, { unit: e.target.value })} /></label>}
                  <label>Hint for {f.label}
                    <input type="text" maxLength={160} value={guidance[f.key].hint ?? ''}
                      onChange={e => guide(f.key, { hint: e.target.value })} /></label>
                </fieldset>)}
              </details>
              {presets.map((item, i) => <div className="scad-actions" key={i}><strong>{item.name}</strong>
                <label><input type="checkbox" checked={!!item.recommended} onChange={e => {
                  setPresets(presets.map(p => ({ ...p, recommended: p === item && e.target.checked })));
                  setPreset({ ...preset, recommended: false });
                }} /> Recommend {item.name}</label>
                <button className="text-button" type="button" onClick={() => setPresets(presets.filter(p => p !== item))}>Remove preset</button>
              </div>)}
              {presets.length < 12 && <details><summary>Add a preset</summary>
                <label>Preset name<input value={preset.name} maxLength={80}
                  onChange={e => setPreset({ ...preset, name: e.target.value })} /></label>
                <label><input type="checkbox" checked={!!preset.recommended} disabled={!preset.name.trim()}
                  onChange={e => {
                    setPreset({ ...preset, recommended: e.target.checked });
                    if (e.target.checked) setPresets(presets.map(p => ({ ...p, recommended: false })));
                  }} /> Recommend this preset</label>
                <Fields fields={fields} values={preset.values} onChange={values => setPreset({ ...preset, values })} />
                <button type="button" className="button button-outline" disabled={!preset.name.trim()} onClick={event => {
                  const invalid = event.currentTarget.closest('details')?.querySelector<HTMLInputElement>('input:invalid');
                  if (invalid) { invalid.focus(); return; }
                  setPresets([...presets, preset]); setPreset({ name: '', values: {} });
                }}>Add to presets</button>
              </details>}
            </div>}
          </>}
          {error && <p role="alert">{error}</p>}
          <button className="button button-primary" disabled={enabled && !fields.length} type="submit">
            {busy ? 'Saving…' : 'Save customization'}</button>
        </fieldset>
      </form>}
  </details>;
}

export function GeneratorSettings({ catalog, path, saved }: { catalog: ScadCatalog; path: string; saved: () => void }) {
  return <section className="scad-settings">
    <div className="manage-heading"><h2>Customizable designs</h2></div>
    <p className="quiet">Enable only designs you trust. Unselected parameters keep their original values.</p>
    {catalog.generators.map(g => <RuleEditor key={`${catalog.revision}:${g.id}`} generator={g} revision={catalog.revision}
      path={path} saved={saved} />)}
  </section>;
}

export type DesignDraft = {
  values: ScadValues; preset?: string; preview?: ScadPreview; dirty?: boolean; error?: string; expanded?: boolean;
};

export function initialDesign(generator?: ScadGenerator): DesignDraft {
  const preset = generator?.presets.find(p => p.recommended);
  return { values: preset?.values ?? {}, preset: preset?.name };
}

function presetSummary(fields: ScadField[], preset: ScadPreset) {
  const dimensions = fields.filter(f => typeof f.defaultValue === 'number' && !f.options &&
    (f.unit || /\b(?:mm|cm|inches)\b/i.test(f.label)));
  const summary = dimensions.length ? dimensions : fields.filter(f => preset.values[f.key] !== f.defaultValue);
  return summary.slice(0, 3).map(f => {
    const value = preset.values[f.key] ?? f.defaultValue;
    const text = f.options?.find(o => o.value === value)?.label ??
      (typeof value === 'boolean' ? value ? 'Yes' : 'No' : value);
    return `${f.label}: ${text}${f.unit ? ` ${f.unit}` : ''}`;
  }).join(' · ');
}

export function Customize({ generator, draft, change, generate, busy, generating, sourceAccess, showPreview }: {
  generator: ScadGenerator; draft: DesignDraft; change: (value: DesignDraft) => void; generate: () => void;
  busy: boolean; generating: boolean; sourceAccess: boolean; showPreview: () => void;
}) {
  const controls = useRef<HTMLFieldSetElement>(null);
  const fields = generator.fields.filter(f => generator.exposed.includes(f.key));
  const personal = fields.filter(f => typeof f.defaultValue === 'string' && !f.options);
  const adjustments = fields.filter(f => !personal.includes(f));
  const ready = !!draft.preview && !draft.dirty;
  const edit = (values: ScadValues, preset?: string) => change({ values, preset, expanded: draft.expanded, preview: draft.preview, dirty: true });
  function preview() {
    const invalid = controls.current?.querySelector<HTMLInputElement>('input[aria-invalid=true], input:invalid');
    if (invalid) {
      const details = invalid.closest('details');
      if (details) details.open = true;
      invalid.focus();
      return;
    }
    generate();
  }
  return <fieldset ref={controls} className="scad-controls" disabled={busy || generating}>
    <legend><SlidersHorizontal size={18} aria-hidden /> Customize</legend>
    {!!generator.presets.length && <div className="scad-presets" role="group" aria-label="Presets">
      {generator.presets.map(p => <button type="button" key={p.name} aria-pressed={draft.preset === p.name}
        onClick={() => { if (draft.preset !== p.name) edit(p.values, p.name); }}>
        <strong>{p.name}{draft.preset === p.name && <Check size={16} aria-hidden />}</strong>
        {p.recommended && <small>Recommended</small>}
        <span>{presetSummary(fields, p)}</span>
      </button>)}
    </div>}
    {!!personal.length && <Fields fields={personal} values={draft.values} onChange={edit} />}
    {!!adjustments.length && (generator.presets.length ? <details className="scad-adjust" open={!!draft.expanded}
      onToggle={event => {
        const expanded = event.currentTarget.open;
        if (expanded !== !!draft.expanded) change({ ...draft, expanded });
      }}>
      <summary>{adjustments.some(f => typeof f.defaultValue === 'number') ? 'Adjust dimensions and options' : 'Adjust options'}</summary>
      <Fields fields={adjustments} values={draft.values} onChange={edit} />
    </details> : <Fields fields={adjustments} values={draft.values} onChange={edit} />)}
    <div className="scad-actions">
      <button type="button" className={`button ${ready ? 'button-outline' : 'button-primary'}`} onClick={preview}>
        <RefreshCw size={16} aria-hidden />{generating ? 'Generating…' : draft.preview ? 'Update preview' : 'Generate preview'}
      </button>
      <button type="button" className="text-button" onClick={() => edit({})}>Restore defaults</button>
    </div>
    {draft.error && <p role="alert">{draft.error}</p>}
    {draft.preview && <div className="scad-actions scad-result" role="status">{!ready
      ? <strong>{generating ? 'Updating your model…' : 'Update the preview before requesting.'}</strong>
      : <><button type="button" className="text-button scad-jump" onClick={showPreview}>View updated preview</button>
        {sourceAccess && <a href={`/api/customizations/${draft.preview.id}/download`} download>
          <Download size={16} aria-hidden /> Download STL</a>}</>}</div>}
  </fieldset>;
}

export function EmptyDesign({ busy }: { busy: boolean }) {
  return <div className="print-visual"><div className="print-picture scad-empty">
    <Box size={44} strokeWidth={1.4} aria-hidden />
    <p role="status">{busy ? 'Building your model…' : 'Generate a preview to see your design and its size.'}</p>
  </div></div>;
}
