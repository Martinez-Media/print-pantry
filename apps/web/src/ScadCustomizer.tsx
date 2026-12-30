import { useId, useState } from 'react';
import { Box, Download, RefreshCw, SlidersHorizontal } from 'lucide-react';
import type { CatalogFile, ScadCatalog, ScadField, ScadGenerator, ScadPreset, ScadPreview, ScadValues } from '@print-pantry/contracts';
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
    <fieldset key={group}><legend>{group}</legend>
      {fields.filter(f => f.group === group).map(f => {
        const value = values[f.key] ?? f.defaultValue;
        const set = (next: string | number | boolean) => onChange({ ...values, [f.key]: next });
        const control = `${id}-${f.key}`;
        return <div className="scad-input" key={f.key}>
          <label htmlFor={control}>{f.label}</label>
          {f.options ? <select id={control} value={String(value)}
            onChange={e => set(f.options![e.target.selectedIndex].value)}>
            {f.options.map(option => <option key={String(option.value)} value={String(option.value)}>{option.label}</option>)}
          </select> : typeof f.defaultValue === 'boolean' ?
            <input id={control} type="checkbox" checked={value === true} onChange={e => set(e.target.checked)} />
            : typeof f.defaultValue === 'number' ? <div className="scad-number">
              {f.min !== undefined && f.max !== undefined && <input type="range" min={f.min} max={f.max}
                step={f.step ?? 'any'} aria-label={`${f.label} slider`} value={Number(value)} onChange={e => set(e.target.valueAsNumber)} />}
              <input type="number" id={control} min={f.min} max={f.max} step={f.step ?? 'any'} required
                value={String(value)} onChange={e => set(e.target.value === '' ? '' : e.target.valueAsNumber)} />
            </div> : <input type="text" id={control} maxLength={f.maxLength ?? 256} value={String(value)}
              onChange={e => set(e.target.value)} />}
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
            exposed: enabled ? exposed : [], presets: enabled ? items.map(p => ({ name: p.name, values: visible(p.values) })) : [] }) });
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
              {presets.map((item, i) => <div className="scad-actions" key={i}><strong>{item.name}</strong>
                <button className="text-button" type="button" onClick={() => setPresets(presets.filter(p => p !== item))}>Remove preset</button>
              </div>)}
              {presets.length < 12 && <details><summary>Add a preset</summary>
                <label>Preset name<input value={preset.name} maxLength={80}
                  onChange={e => setPreset({ ...preset, name: e.target.value })} /></label>
                <Fields fields={fields} values={preset.values} onChange={values => setPreset({ ...preset, values })} />
                <button type="button" className="button button-outline" disabled={!preset.name.trim()} onClick={() => {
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
  values: ScadValues; preset?: string; preview?: ScadPreview; dirty?: boolean; error?: string;
};

export function Customize({ generator, draft, change, generate, busy, sourceAccess }: {
  generator: ScadGenerator; draft: DesignDraft; change: (value: DesignDraft) => void; generate: () => void;
  busy: boolean; sourceAccess: boolean;
}) {
  const fields = generator.fields.filter(f => generator.exposed.includes(f.key));
  const edit = (values: ScadValues, preset?: string) => change({ values, preset, preview: draft.preview, dirty: true });
  return <fieldset className="scad-controls" disabled={busy}>
    <legend><SlidersHorizontal size={18} aria-hidden /> Customize</legend>
    {!!generator.presets.length && <div className="scad-actions">
      {generator.presets.map(p => <button className="button button-outline" type="button" key={p.name}
        aria-pressed={draft.preset === p.name} onClick={() => edit(p.values, p.name)}>{p.name}</button>)}
    </div>}
    <Fields fields={fields} values={draft.values} onChange={edit} />
    <div className="scad-actions">
      <button type="button" className="button button-primary" onClick={generate}>
        <RefreshCw size={16} aria-hidden />{busy ? 'Generating…' : draft.preview ? 'Update preview' : 'Generate preview'}
      </button>
      <button type="button" className="text-button" onClick={() => edit({})}>Reset parameters</button>
    </div>
    {draft.error && <p role="alert">{draft.error}</p>}
    {draft.preview && <div className="scad-actions" role="status">{draft.dirty
      ? <strong>Preview is out of date. Update it before requesting.</strong>
      : <><span>{draft.preview.dimensions.map(n => Number(n.toFixed(2))).join(' × ')} mm</span>
        {sourceAccess && <a href={`/api/customizations/${draft.preview.id}/download`} download>
          <Download size={16} aria-hidden /> Download STL</a>}</>}</div>}
  </fieldset>;
}

export function EmptyDesign({ busy }: { busy: boolean }) {
  return <div className="print-visual"><div className="print-picture scad-empty">
    <Box size={44} strokeWidth={1.4} aria-hidden />
    <p role="status">{busy ? 'Building your model…' : 'Choose your settings, then generate a preview.'}</p>
  </div></div>;
}
