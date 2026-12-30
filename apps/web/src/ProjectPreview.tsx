import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Box, Image as ImageIcon, ImageOff, Maximize, Minimize } from 'lucide-react';
import type { CatalogFile, CatalogProjectDetail } from '@print-pantry/contracts';
import { safeSameOriginUrl } from './api.js';
import type { PreparedMesh } from './meshGeometry.js';
import type { ModelPaletteState } from './ModelPalette.js';

function Poster({ url, alt, priority = false, lazy = false }: {
  url: string | null; alt: string; priority?: boolean; lazy?: boolean;
}) {
  const src = safeSameOriginUrl(url);
  const [failed, setFailed] = useState<string>();
  return src && src !== failed
    ? <img key={src} alt={alt} loading={lazy ? 'lazy' : 'eager'} fetchPriority={priority ? 'high' : 'auto'}
      decoding="async" src={src} onError={() => setFailed(src)} />
    : <span className="image-placeholder"><ImageOff aria-hidden="true" /><small>No image available</small></span>;
}

// Native lazy loading can request the entire catalog page well before it scrolls into view.
export function GalleryPreview({ url, index }: { url: string | null; index: number }) {
  const target = useRef<HTMLSpanElement>(null);
  const [nearby, setNearby] = useState(index < 2 || typeof IntersectionObserver === 'undefined');
  useEffect(() => {
    if (nearby || !target.current) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) setNearby(true);
    }, { rootMargin: '180px' });
    observer.observe(target.current);
    return () => observer.disconnect();
  }, [nearby]);
  return nearby ? <Poster url={url} alt="" priority={index === 0} lazy={index >= 2} />
    : <span className="gallery-target" ref={target} />;
}

export function ExpandPreview() {
  const [expanded, setExpanded] = useState(false);
  const [failed, setFailed] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const sync = () => setExpanded(document.fullscreenElement === button.current?.closest('.preview-frame, .mesh-viewer'));
    document.addEventListener('fullscreenchange', sync);
    return () => document.removeEventListener('fullscreenchange', sync);
  }, []);
  if (!document.fullscreenEnabled) return null;
  const label = expanded ? 'Exit fullscreen' : 'Enter fullscreen';
  return <>
    <button className="preview-icon" ref={button} type="button" aria-label={label} title={label}
      onClick={async () => {
        setFailed(false);
        try {
          if (expanded) await document.exitFullscreen();
          else await button.current?.closest('.preview-frame, .mesh-viewer')?.requestFullscreen();
        } catch { setFailed(true); }
      }}>
      {expanded ? <Minimize size={18} /> : <Maximize size={18} />}
    </button>
    {failed && <span role="status">Fullscreen unavailable</span>}
  </>;
}

function modelUrl(file: CatalogFile) {
  if (file.available && file.fileType === 'mesh' && ['.stl', '.3mf'].includes(file.extension.toLowerCase())) {
    return safeSameOriginUrl(file.geometryUrl);
  }
}

type LoadedPreview = { Viewer: typeof import('./MeshViewer.js').default; mesh: PreparedMesh };

export function InteractivePreview({ name, url, poster, onSnapshot, file, palette, hidePalette, custom }: {
  hidePalette?: boolean; custom?: boolean;
  file?: CatalogFile; palette?: ModelPaletteState;
  name: string; url: string; poster?: ReactNode; onSnapshot?: (data: string) => void;
}) {
  const [loaded, setLoaded] = useState<LoadedPreview>();
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [showSample, setShowSample] = useState(false);
  useEffect(() => {
    let active = true;
    let worker: Worker | undefined;
    const geometry = new Promise<PreparedMesh>((resolve, reject) => {
      worker = new Worker(new URL('./mesh.worker.ts', import.meta.url), { type: 'module' });
      worker.onmessage = ({ data }: MessageEvent<PreparedMesh | null>) => {
        worker?.terminate();
        if (data) resolve(data);
        else reject();
      };
      worker.onerror = reject;
      worker.postMessage(url);
    });
    Promise.all([import('./MeshViewer.js'), geometry]).then(([module, mesh]) => {
      if (active) setLoaded({ Viewer: module.default, mesh });
    }).catch(() => {
      worker?.terminate();
      if (active) setError('Could not load this 3D preview.');
    });
    return () => { active = false; worker?.terminate(); };
  }, [url, attempt]);

  if (error) return <>
    {poster}
    <div className="mesh-state" role="alert">{error}
      <button type="button" className="button button-small button-outline" onClick={() => {
        setError('');
        setLoaded(undefined);
        setAttempt(value => value + 1);
      }}>Retry preview</button>
    </div>
  </>;
  if (!loaded) return <>
    {poster}
    <div className="mesh-state" role="status"><span className="spinner" />Loading 3D preview…</div>
  </>;
  if (loaded.mesh.sampled && !showSample) return <>
    {poster}
    <div className="mesh-state" role="status">Only a sample is available. Some surfaces will be missing.
      <button type="button" className="button button-small button-outline" onClick={() => setShowSample(true)}>View sample</button>
    </div>
  </>;
  return <loaded.Viewer fileName={name} file={file} palette={palette} hidePalette={hidePalette} custom={custom} geometry={loaded.mesh} embedded={Boolean(poster)} onSnapshot={onSnapshot}
    onUnavailable={() => setError('3D graphics are unavailable. Check WebGL support in your browser.')} />;
}

export function FilePreview({ file, palette }: { file: CatalogFile; palette?: ModelPaletteState }) {
  const [open, setOpen] = useState(false);
  const url = modelUrl(file);
  if (!url) return null;
  return <div className="mesh-preview-control">
    <button aria-expanded={open} aria-label={`${open ? 'Hide' : 'Explore'} 3D preview for ${file.name}`}
      className="button button-small button-outline" onClick={() => setOpen(!open)} type="button">
      {open ? 'Hide 3D' : 'Explore 3D'}
    </button>
    {open && <InteractivePreview key={`${url}:${file.versionId}`} name={file.name} url={url} file={file} palette={palette} />}
  </div>;
}

export function ProjectPreview({ project, sourceAccess, chosen, onUsePart, busy, optionName, palette }: {
  palette?: ModelPaletteState;
  project: CatalogProjectDetail; sourceAccess: boolean; chosen?: ReadonlyMap<string, string>;
  onUsePart?: (file: CatalogFile) => void; busy?: boolean; optionName?: string;
}) {
  const [selected, setSelected] = useState('');
  const [open, setOpen] = useState(false);
  const [exitFailed, setExitFailed] = useState(false);
  const models = sourceAccess ? project.files.filter(modelUrl) : [];
  const model = models.find(file => file.id === selected) ?? models[0];
  const url = model && modelUrl(model);
  const part = (open || selected) && model;
  const included = model && chosen?.get(model.id) === model.versionId;
  const poster = <div className="detail-preview">
    <Poster url={part ? part.previewUrl : project.previewUrl} alt={`Preview of ${part ? part.name : project.name}`} priority />
  </div>;
  return <section className="preview-frame" aria-label="Project preview">
    {open && url ? <InteractivePreview key={`${url}:${model.versionId}`} name={model.name} url={url} file={model} palette={palette} poster={poster} /> : poster}
    {(url || (project.previewUrl && document.fullscreenEnabled)) && <div className="preview-actions">
      {url && <>
        <button className={`button ${open ? 'button-outline' : 'button-primary'}`} type="button"
          aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? <><ImageIcon size={17} />Show image</> : <><Box size={17} />View in 3D</>}
        </button>
        {models.length > 1
          ? <select aria-label="3D model" value={model.id} onChange={event => setSelected(event.target.value)}>
            {models.map(file => <option key={file.id} value={file.id}>{file.variant ? `${file.variant} / ` : ''}{file.name}</option>)}
          </select>
          : <span title={model.name}>{model.name}</span>}
      </>}
      <ExpandPreview />
    </div>}
    {url && onUsePart && model.versionId && project.available && <div className="preview-selection">
      {exitFailed ? <p role="alert">Exit fullscreen, then choose the part again.</p>
        : included ? <p>{model.name} is in your request.</p>
        : optionName && <p>Use {model.name} instead of “{optionName}”?</p>}
      <button className="button button-outline" type="button" disabled={included || busy}
        onClick={async () => {
          if (document.fullscreenElement) {
            try { await document.exitFullscreen(); }
            catch { setExitFailed(true); return; }
          }
          setExitFailed(false);
          onUsePart(model);
        }}>Use this part</button>
    </div>}
  </section>;
}
