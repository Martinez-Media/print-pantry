import { useEffect, useRef, useState } from 'react';
import { ArrowRight, Check, ChevronDown, Search } from 'lucide-react';
import type { CatalogFile, ModelColor, PrintOption, PrintSettings, ScadGenerator } from '@print-pantry/contracts';
import { GalleryPreview, InteractivePreview } from './ProjectPreview.js';
import { safeSameOriginUrl, useResource } from './api.js';
import type { ModelPaletteState } from './ModelPalette.js';
import { modelName, nearestSwatch } from './print-models.js';
import './print-model.css';

type Projection = { palette: ModelColor[]; view: string; mask: string; approximate?: boolean };

function optionName(option: PrintOption) {
  return `${option.name}${option.isDefault ? ' (recommended)' : ''}${option.available ? '' : ' — unavailable'}`;
}

export function ModelPicker({ groups, selected, options, generators, mode, canSelectFiles, choose, disabled }: {
  generators: ScadGenerator[];
  groups: CatalogFile[][]; selected?: CatalogFile; options: PrintOption[]; mode: string;
  canSelectFiles: boolean; choose: (mode: string) => void; disabled: boolean;
}) {
  const [search, setSearch] = useState('');
  const [open, setOpen] = useState(false);
  const [limit, setLimit] = useState(8);
  const toggle = useRef<HTMLButtonElement>(null);
  const option = options.find(o => o.id === mode);
  const generator = generators.find(g => mode === `custom:${g.id}`);
  const current = generator ? `${generator.name} · Customizable` : selected ? modelName(selected) : option ? optionName(option)
    : mode === 'files' ? 'Choose exact files' : mode === 'operator' ? 'Let the operator choose' : 'Review and choose again';
  const label = mode === 'operator' && groups.length ? 'Choose a model' : 'Model';
  const matches = groups.filter(group => group.some(f => modelName(f).toLowerCase().includes(search.trim().toLowerCase())));
  function close() {
    setOpen(false);
    setSearch('');
    setLimit(8);
    toggle.current?.focus();
  }
  function pick(value: string) {
    choose(value);
    close();
  }
  const hasChoices = canSelectFiles || groups.length > 0 || options.length > 0 || generators.length > 0;
  if (!hasChoices && mode === 'operator') return null;
  return <div className="model-picker" onKeyDown={event => {
    if (open && event.key === 'Escape') { event.preventDefault(); close(); }
  }}>
    <button ref={toggle} type="button" className="model-toggle" disabled={disabled} aria-expanded={open} aria-label={`${label} ${current}`}
      onClick={() => open ? close() : setOpen(true)}>
      <span>{label}</span>
      <strong>{current}</strong><ChevronDown size={18} aria-hidden />
    </button>
    {open && <div className="model-list" role="group" aria-label="Print options">
      <div className="model-modes">
        {generators.map(g => <button key={g.id} type="button" aria-pressed={generator?.id === g.id}
          onClick={() => pick(`custom:${g.id}`)}>Customize {g.name}</button>)}
        {options.map(o => <button key={o.id} type="button" disabled={!o.available} aria-pressed={mode === o.id}
          onClick={() => pick(o.id)}>{optionName(o)}</button>)}
        <button type="button" aria-pressed={mode === 'operator'} onClick={() => pick('operator')}>Let the operator choose</button>
        {canSelectFiles && <button type="button" aria-pressed={mode === 'files'} onClick={() => pick('files')}>Choose exact files</button>}
      </div>
      {groups.length > 4 && <label><Search size={16} aria-hidden />
        <input type="search" placeholder="Find a model" aria-label="Find a model" value={search}
          onChange={event => { setSearch(event.target.value); setLimit(8); }}
          onKeyDown={e => { if (e.key === 'Enter') e.preventDefault(); }} /></label>}
      {!!search && !matches.length && <p role="status">No models match. Try a shorter name.</p>}
      {matches.slice(0, limit).map(([first, ...others], i) => <div key={first.id}>
        <button className="model-tile" type="button" disabled={disabled} aria-pressed={first.id === selected?.id}
          onClick={() => pick(`model:${first.printVersion}`)}>
          <span><GalleryPreview url={first.previewUrl} index={i} /></span>
          <strong>{modelName(first)}</strong>{first.variant && <small> · {first.variant}</small>}
          {first.id === selected?.id && <Check size={17} aria-label="Selected" />}
        </button>
        {!!others.length && <details><summary>Other versions ({others.length})</summary>
          {others.map(file => <button key={file.id} className="text-button" type="button" disabled={disabled}
            aria-pressed={file.id === selected?.id} onClick={() => pick(`model:${file.printVersion}`)}>
            {modelName(file)} · {file.extension.slice(1).toUpperCase()}</button>)}
        </details>}
      </div>)}
      {matches.length > limit && <button type="button" className="text-button" onClick={() => setLimit(limit + 8)}>Show more models</button>}
    </div>}
  </div>;
}

function ProjectedModel({ data, hexes, name }: { data: Projection; hexes: string[]; name: string }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [source, setSource] = useState<{ mask: string; image: ImageData }>();
  const [error, setError] = useState(false);
  useEffect(() => {
    const image = new Image();
    image.onload = () => {
      const buffer = document.createElement('canvas');
      buffer.width = buffer.height = 640;
      const ctx = buffer.getContext('2d');
      if (!ctx) { setError(true); return; }
      ctx.drawImage(image, 0, 0);
      // Trim the empty edges of the square projection once, not on each recolor.
      const pixels = ctx.getImageData(0, 0, 640, 640).data;
      let left = 640, top = 640, right = -1, bottom = -1;
      for (let i = 0; i < pixels.length; i += 4) {
        if (!pixels[i]) continue;
        const x = i / 4 % 640, y = Math.floor(i / 4 / 640);
        left = Math.min(left, x); right = Math.max(right, x);
        top = Math.min(top, y); bottom = Math.max(bottom, y);
      }
      if (right < 0) { setError(true); return; }
      setSource({ mask: data.mask, image: ctx.getImageData(left, top, right - left + 1, bottom - top + 1) });
    };
    image.onerror = () => setError(true);
    image.src = `data:image/png;base64,${data.mask}`;
    return () => { image.onload = image.onerror = null; };
  }, [data.mask]);
  const key = hexes.join(',');
  useEffect(() => {
    if (!source || source.mask !== data.mask) return;
    const ctx = canvas.current?.getContext('2d');
    if (!ctx) { setError(true); return; }
    const rgb = key.split(',').map(hex => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16)));
    const { data: input, width, height } = source.image;
    const out = ctx.createImageData(width, height);
    for (let i = 0; i < input.length; i += 4) {
      const color = rgb[input[i] - 1];
      if (!color) continue;
      const shade = input[i + 1] / 160;
      for (let j = 0; j < 3; j++) out.data[i + j] = (color[j] + 12) * shade;
      out.data[i + 3] = 255;
    }
    ctx.putImageData(out, 0, 0);
  }, [source, data.mask, key]);
  if (error) return <p role="alert">Color preview unavailable. You can still choose colors.</p>;
  return <canvas ref={canvas} role="img" aria-label={`${name} in your chosen colors`}
    width={source?.image.width ?? 640} height={source?.image.height ?? 640} />;
}

function ColorRows({ file, state, data, hexes }: {
  file: CatalogFile; state: ModelPaletteState; data: Projection; hexes: string[];
}) {
  const [editing, setEditing] = useState<number>();
  const versionId = file.versionId!;
  const edits = state.edits.filter(item => item.choice.versionId === versionId);
  const matches = data.palette.map(part => nearestSwatch(part, state.swatches));
  function choose(slot: number, s: PrintSettings['swatches'][number]) {
    state.change(versionId, slot, { label: data.palette[slot].label, hex: s.hex, description: `${s.material} · ${s.color}`,
      choice: { assetId: file.id, versionId, slot, kind: 'swatch', swatchId: s.id, swatchVersion: s.version } });
  }
  const suggested = matches.filter((match, i) => match && !edits.some(edit => edit.choice.slot === i));
  return <fieldset className="slot-list" disabled={state.busy}>
    <legend>Colors</legend>
    <p className="quiet">{data.palette.every(p => p.suggested)
      ? 'These are example colors. Pick your own or let us choose.' : 'Keep the original look or change any color.'}</p>
    {data.palette.map((part, slot) => {
      const match = matches[slot];
      const exact = match && match.hex.toLowerCase() === part.hex.toLowerCase();
      const current = edits.find(edit => edit.choice.slot === slot);
      const description = current?.description ?? (state.defaultHex ? 'Request default' :
        exact ? match.color : part.suggested ? 'Choose for me' : 'Original · needs review');
      return <div key={slot} className="slot-item">
        <button className="slot-row" type="button" aria-expanded={editing === slot}
          onClick={() => setEditing(editing === slot ? undefined : slot)}>
          <span className="swatch-dot" style={{ backgroundColor: part.hex }} aria-hidden />
          <span>{part.label}</span><ArrowRight size={14} aria-hidden />
          <span className="swatch-dot" style={{ backgroundColor: hexes[slot] }} aria-hidden />
          <span>{description}{!current && !exact && match && <small>Suggested: {match.color}</small>}</span>
          <ChevronDown size={16} aria-hidden />
        </button>
        {editing === slot && <div className="slot-choices">
          <button type="button" className="text-button" onClick={() => {
            state.change(versionId, slot, part.suggested ? undefined : { label: part.label, hex: part.hex, description: 'Original',
              choice: { assetId: file.id, versionId, slot, kind: 'original' } });
            setEditing(undefined);
          }}>
            {part.suggested ? 'Choose for me' : `Keep original · ${part.hex}`}
          </button>
          {match && !exact && <button type="button" className="text-button" onClick={() => { choose(slot, match); setEditing(undefined); }}>
            Try {match.color} instead</button>}
          {part.material && !state.swatches.some(s => s.available && s.material.toUpperCase() === part.material?.toUpperCase()) &&
            <p>No {part.material} in the palette. A material change needs review.</p>}
          <div>{state.swatches.filter(s => s.available).map(s => <button type="button" key={s.id} title={`${s.material} · ${s.color}`}
            aria-label={`${s.material} · ${s.color}`} aria-pressed={current?.choice.kind === 'swatch' &&
              current.choice.swatchId === s.id && current.choice.swatchVersion === s.version}
            onClick={() => { choose(slot, s); setEditing(undefined); }}>
            <span className="swatch-dot" style={{ backgroundColor: s.hex }} />{s.color}
          </button>)}</div>
          <label>Custom color (special request)<input type="color" value={hexes[slot]} onChange={e => {
            const hex = e.target.value.toUpperCase();
            state.change(versionId, slot, { label: part.label, hex, description: `Special request ${hex}`,
              choice: { assetId: file.id, versionId, slot, kind: 'custom', hex } });
          }} /></label>
        </div>}
      </div>;
    })}
    <div className="slot-actions">
      {!!suggested.length && <button type="button" className="text-button" onClick={() => matches.forEach((match, i) => {
        if (match && !edits.some(edit => edit.choice.slot === i)) choose(i, match);
      })}>Use closest available ({suggested.length})</button>}
      {!!edits.length && <button type="button" className="text-button" onClick={() => state.change(versionId)}>Reset colors</button>}
    </div>
    {data.approximate && <p role="status">Some colors are approximate. We’ll check them before printing.</p>}
  </fieldset>;
}

export function PrintModel({ file, state, sourceAccess, showName, onPalette, custom, children }: {
  custom?: { visual: React.Ref<HTMLDivElement>; dimensions: number[]; stale: boolean; generating: boolean };
  children?: React.ReactNode;
  file: CatalogFile; state: ModelPaletteState; sourceAccess: boolean; showName: boolean;
  onPalette: (version: string, colors: ModelColor[] | null) => void;
}) {
  const [view, setView] = useState('');
  const [rotate, setRotate] = useState(false);
  const url = sourceAccess && safeSameOriginUrl(file.geometryUrl);
  const version = file.versionId!;
  const path = custom ? `/api/customizations/${encodeURIComponent(version)}/preview`
    : `/api/catalog/assets/${encodeURIComponent(file.id)}/print-preview?versionId=${encodeURIComponent(version)}`;
  const { data, error, reload } = useResource<Projection>(view ? `${path}${custom ? '?' : '&'}view=${view}` : path);
  useEffect(() => {
    if (data) onPalette(version, data.palette);
    else if (error && !view) onPalette(version, null);
  }, [data, error, view, version, onPalette]);
  const hexes = data?.palette.map((part, i) => state.edits.find(e => e.choice.versionId === version &&
    e.choice.slot === i)?.hex ?? state.defaultHex ?? part.hex) ?? [];
  return <div className="print-model">
    <div className="print-visual" ref={custom?.visual} tabIndex={custom ? -1 : undefined}
      role={custom ? 'group' : undefined} aria-label={custom ? `${modelName(file)} preview` : undefined}>
      {custom && <div className={`scad-size${custom.stale ? ' scad-stale' : ''}`} role="status">
        {custom.stale ? <strong>{custom.generating ? 'Updating preview…' : 'Previous preview · Settings changed'}</strong>
          : <><span>Width × depth × height</span>
            <strong>≈ {custom.dimensions.map(n => Number(n.toFixed(2))).join(' × ')} mm</strong></>}
      </div>}
      <div className="print-picture">
        {rotate && url ? <InteractivePreview name={file.name} url={url} file={file} palette={state} hidePalette custom={!!custom} />
          : data ? <ProjectedModel data={data} hexes={hexes} name={modelName(file)} />
          : custom ? <p role="status">{error ? 'Preview unavailable' : 'Loading preview…'}</p>
          : <GalleryPreview url={file.previewUrl} index={0} />}
      </div>
      <div className="model-views">
        {!rotate && data && ['front', 'back', 'top', 'bottom'].map(angle => <button type="button" key={angle}
          aria-pressed={data.view === angle} onClick={() => setView(angle)}>{angle}</button>)}
        {url && <button type="button" onClick={() => setRotate(!rotate)}>{rotate ? 'Show image' : 'Rotate in 3D'}</button>}
      </div>
    </div>
    <div className="model-config">
      {children}
      {showName && <h3>{modelName(file)}</h3>}
      {error ? <p role="status">{custom ? 'Preview unavailable. Retry or update the preview.' : 'Color preview unavailable. We’ll check the model before printing.'} <button type="button"
        className="text-button" onClick={view ? () => setView('') : reload}>Retry preview</button>
        {state.edits.some(e => e.choice.versionId === version) &&
          <button type="button" className="text-button" onClick={() => state.change(version)}>Reset colors</button>}</p> : !data ? <p role="status">Loading model colors…</p>
        : <ColorRows state={state} data={data} hexes={hexes} file={file} />}
    </div>
  </div>;
}
