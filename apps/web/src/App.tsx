import { useCallback, useEffect, useRef, useState } from 'react';
import { BrowserRouter, Link, matchPath, Navigate, useLocation, useNavigate } from 'react-router-dom';
import { Box, FolderOpen, ListChecks, Printer, SlidersHorizontal } from 'lucide-react';
import { RequestsPage } from './RequestsPage.js';
import { useCatalog } from './useCatalog.js';
import { FilePreview, GalleryPreview, ProjectPreview } from './ProjectPreview.js';
import type { ColorEdit, ModelPaletteState } from './ModelPalette.js';
import { detailNames, maxModelColors, type ModelColor, type ModelColorChoice } from '@print-pantry/contracts';
import { ModelPicker, PrintModel } from './PrintModel.js';
import { Customize, EmptyDesign, generatedFile, GeneratorSettings, initialDesign, type DesignDraft } from './ScadCustomizer.js';
import { modelGroups, modelName, primaryModel } from './print-models.js';
import { ImportQueue } from './ImportQueue.js';
import { SourceDiscovery } from './SourceDiscovery.js';
import { ProjectFileEditor } from './ProjectFileEditor.js';
import { SettingsPage } from './SettingsPage.js';
import { LoginForm, SetupPage } from './AuthForms.js';
import { SessionGate } from './SessionGate.js';
import { Workshop } from './Workshop.js';
import { LibraryImport } from './LibraryImport.js';
import { LibraryReviewPage } from './LibraryReview.js';
import type {
  CatalogFile, CatalogProjectDetail, CatalogProjectSummary, PendingFulfillment, PrintOption, PrintRequestDetail, PrintRequestSelection,
  ScadCatalog, ScadPreview, SessionUser as User, SubmitFulfillment, SubmitPrintRequest,
} from '@print-pantry/contracts';
import { ApiError, apiRequest, errorMessage, safeSameOriginUrl, useResource } from './api.js';
import { useSubmissionKey } from './useSubmissionKey.js';
import { chosenSwatch, defaultIntent, preferenceName, PrintChoices, usePrintSettings } from './PrintChoices.js';
import { OptionEditor } from './PrintOperations.js';
import './project-request.css';
import './project-manage.css';

type RequestResponse = { request: PrintRequestDetail };
type Project = CatalogProjectDetail;
type ProjectResponse = { project: Project };

function withProjectFiles(project: Project, source: Project): Project {
  return { ...project, files: source.files, assetCount: source.assetCount, previewUrl: source.previewUrl };
}

const requestableFileTypes = new Set(['mesh', 'source', 'print']);

function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return 'Size unavailable';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let size = bytes / 1024;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  return `${new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(size)} ${units[unit]}`;
}

function ProjectCard({ project, index, filtered, onOpen, onTag }: {
  project: CatalogProjectSummary; index: number; filtered: boolean; onOpen: () => void; onTag: (tag: string) => void;
}) {
  return (
    <article className="project-card">
      <Link className="project-card-button" id={`project-${project.id}`} to={`/projects/${encodeURIComponent(project.id)}`}
        state={{ fromLibrary: true, filtered }}
        aria-label={`Open ${project.name} · ${project.available ? 'Available' : 'Files unavailable'}`}
        onClick={event => {
          if (!event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey && event.button === 0) onOpen();
        }}>
        <span className="project-image">
          <GalleryPreview url={project.previewUrl} index={index} />
          {!project.available && <span className="image-unavailable">Files unavailable</span>}
        </span>
        <span className="project-card-copy">
          <span className="project-name">{project.name}</span>
          {project.description && <span className="project-description">{project.description}</span>}
          <span className="project-card-foot">
            <span>{[project.category, project.subcategory].filter(Boolean).join(' / ')}</span>
            <span>{project.assetCount} {project.assetCount === 1 ? 'file' : 'files'}</span>
          </span>
        </span>
      </Link>
      {!!project.tags?.length && <div className="card-tags">{project.tags.map(tag =>
        <button className="tag" aria-label={`Search for tag ${tag}`} key={tag} onClick={() => onTag(tag)}>{tag}</button>)}</div>}
    </article>
  );
}

function LocalPathControl({ path, label }: { path?: string | null; label: string }) {
  const [message, setMessage] = useState('');
  const [showFallback, setShowFallback] = useState(false);
  const [copying, setCopying] = useState(false);

  async function copyPath() {
    if (!path) return;
    setCopying(true);
    setMessage('');
    setShowFallback(false);
    try {
      if (!navigator.clipboard?.writeText) throw new Error('Clipboard access is unavailable.');
      await navigator.clipboard.writeText(path);
      setMessage(`${label} path copied. Paste it in your file browser to open it.`);
    } catch {
      setMessage('Clipboard access was blocked. Select the path below and copy it manually.');
      setShowFallback(true);
    } finally {
      setCopying(false);
    }
  }

  return (
    <div className="path-control">
      <button className="button button-quiet" disabled={!path || copying} onClick={() => void copyPath()} type="button">
        {copying ? 'Copying…' : `Copy ${label} path`}
      </button>
      {message && <span className="path-feedback" role="status">{message}</span>}
      {showFallback && path && (
        <label className="fallback-path">
          Local path — select and copy
          <input aria-label="Local path to copy manually" onFocus={(event) => event.currentTarget.select()} readOnly value={path} />
        </label>
      )}
    </div>
  );
}

type MetadataPatch = Partial<Pick<Project, 'description' | 'tags' | 'designer' | 'sourceUrl' | 'license' | 'notes' | 'englishTitle'>>;

function MetadataEditor({
  project,
  onSave,
  busy,
  conflict,
  onReset,
}: {
  project: Project;
  onSave: (metadata: MetadataPatch & { metadataVersion: string }) => Promise<void>;
  busy: boolean;
  conflict: boolean;
  onReset: () => void;
}) {
  const [designer, setDesigner] = useState(project.designer || '');
  const [englishTitle, setEnglishTitle] = useState(project.englishTitle ?? '');
  const [sourceUrl, setSourceUrl] = useState(project.sourceUrl || '');
  const [license, setLicense] = useState(project.license || '');
  const [notes, setNotes] = useState(project.notes || '');
  const [description, setDescription] = useState(project.description || '');
  const [tags, setTags] = useState((project.tags || []).join(', '));

  const changes: MetadataPatch = {};
  const text = { description, designer, sourceUrl, license, notes };
  for (const key of Object.keys(text) as (keyof typeof text)[]) {
    if (text[key] !== (project[key] ?? '')) changes[key] = text[key] || null;
  }
  if (tags !== project.tags.join(', ')) {
    const next = tags.split(',').map(tag => tag.trim()).filter(Boolean);
    if (next.length !== project.tags.length || next.some((tag, index) => tag !== project.tags[index])) changes.tags = next;
  }
  if (englishTitle !== (project.englishTitle ?? '') && englishTitle.trim() !== (project.englishTitle ?? '')) {
    changes.englishTitle = englishTitle.trim() || null;
  }
  const canSave = !busy && !conflict && Object.keys(changes).length > 0;

  return (
    <form className="metadata-form" onSubmit={event => {
      event.preventDefault();
      if (canSave && project.metadataVersion) void onSave({ ...changes, metadataVersion: project.metadataVersion });
    }}>
      <div className="manage-heading">
        <h2>Project details</h2>
        <Link className="button button-quiet" to={`/library-review?project=${project.id}`}><ListChecks size={17} aria-hidden />Review names</Link>
      </div>
      <fieldset disabled={busy}>
      <label>English display title<input maxLength={256} placeholder={project.originalName} value={englishTitle} onChange={(event) => setEnglishTitle(event.target.value)} /></label>
      <label>Description<textarea rows={2} value={description} onChange={(event) => setDescription(event.target.value)} /></label>
      <label>Designer<input value={designer} onChange={(event) => setDesigner(event.target.value)} /></label>
      <label>License<input value={license} onChange={(event) => setLicense(event.target.value)} /></label>
      <label className="wide">Tags (comma-separated)<input value={tags} onChange={(event) => setTags(event.target.value)} /></label>
      <label className="wide">Source URL<input inputMode="url" type="url" maxLength={2048} value={sourceUrl} onChange={(event) => setSourceUrl(event.target.value)} /></label>
      <label>Operator notes<textarea rows={2} value={notes} onChange={(event) => setNotes(event.target.value)} /></label>
      <div className="form-actions">
        <button className="button button-primary" disabled={!canSave || !project.metadataVersion} type="submit">{busy ? 'Saving…' : 'Save metadata'}</button>
        {canSave && <button className="button button-quiet" onClick={onReset} type="button">Discard changes</button>}
      </div>
      </fieldset>
    </form>
  );
}

const projectTabs = [
  { id: 'overview', label: 'Overview', icon: Box },
  { id: 'request', label: 'Request', icon: Printer },
  { id: 'workspace', label: 'Workspace', icon: FolderOpen },
  { id: 'manage', label: 'Manage', icon: SlidersHorizontal },
] as const;
type ProjectTab = typeof projectTabs[number]['id'];

function ProjectPrint({ project, sourceAccess, operator, tab, showRequest, refreshFiles, fileRevision, children, overview }: {
  project: Project; sourceAccess: boolean; operator: boolean; tab: ProjectTab; showRequest: () => void;
  children: React.ReactNode; overview: React.ReactNode;
  refreshFiles: (signal?: AbortSignal) => Promise<void>;
  fileRevision: number;
}) {
  const printFiles = project.files.filter((file) => requestableFileTypes.has(file.fileType.toLowerCase()));
  const selectableFiles = printFiles.filter((file) => file.available && file.versionId);
  const [versions, setVersions] = useState(new Map<string, string>());
  const options = useResource<{ revision: number; items: PrintOption[] }>(`/api/projects/${encodeURIComponent(project.id)}/print-options`, fileRevision);
  const settings = usePrintSettings();
  const customPath = `/api/projects/${encodeURIComponent(project.id)}/customizers`;
  const hasDesigns = selectableFiles.some(f => f.extension.toLowerCase() === '.scad');
  const custom = useResource<ScadCatalog>(hasDesigns ? customPath : null, fileRevision);
  const generators = custom.data?.generators.filter(g => g.enabled) ?? [];
  const [drafts, setDrafts] = useState<Record<string, DesignDraft>>({});
  const [generating, setGenerating] = useState(false);
  const [customMessage, setCustomMessage] = useState('');
  const [choice, setChoice] = useState<string | null>(null);
  const groups = modelGroups(selectableFiles);
  const primary = primaryModel(groups);
  const mode = choice ?? options.data?.items.find(o => o.isDefault && o.available)?.id ??
    (options.data && generators.length === 1 && !groups.length ? `custom:${generators[0].id}`
      : options.data && primary ? `model:${primary.versionId}` : 'operator');
  const generator = generators.find(g => mode === `custom:${g.id}`);
  const draftKey = `${project.id}:${custom.data?.revision}:${mode}`;
  const draft = drafts[draftKey] ?? initialDesign(generator);
  const visual = useRef<HTMLDivElement>(null);
  const focusPreview = useRef(false);
  function showPreview() {
    visual.current?.focus({ preventScroll: true });
    visual.current?.scrollIntoView({ block: 'nearest' });
  }
  const updateDraft = (next: DesignDraft) => setDrafts(previous => ({ ...previous, [draftKey]: next }));
  const preview = generator && draft.preview && generatedFile(generator.name, draft.preview.id, sourceAccess);
  const model = selectableFiles.find(file => file.printVersion && `model:${file.printVersion}` === mode);
  const option = options.data?.items.find(o => o.id === mode && o.available);
  const needsChoice = mode === 'files' ? !sourceAccess || !selectableFiles.length : mode !== 'operator' && !option && !model && !generator;
  const waiting = choice === null && ((!options.data && !options.error) || (hasDesigns && !custom.data && !custom.error));
  const [intent, setIntent] = useState(defaultIntent);
  const [colorEdits, setColorEdits] = useState<ColorEdit[]>([]);
  const [palettes, setPalettes] = useState(new Map<string, ModelColor[] | null>());
  const rememberPalette = useCallback((version: string, colors: ModelColor[] | null) => {
    setPalettes(previous => new Map(previous).set(version, colors));
  }, []);
  const submission = useSubmissionKey();
  const [notes, setNotes] = useState('');
  const [error, setError] = useState('');
  const [receipt, setReceipt] = useState<{ target: string; reference: string; summary: string; next: string; notes?: string }>();
  const receiptRef = useRef<HTMLDivElement>(null);
  const [busy, setBusy] = useState(false);
  const selectedFiles = selectableFiles.filter(file => versions.get(file.id) === file.versionId);
  const changedFiles = mode === 'files' && selectedFiles.length !== versions.size;
  const selected: PrintRequestSelection[] = selectedFiles.map(file => ({ assetId: file.id, versionId: file.versionId! }));
  const optionModels = option?.models ?? option?.selected.map(s => ({ id: s.assetId, versionId: s.versionId }));
  const models = generator ? preview ? [preview] : [] : model ? [model] : mode === 'files' ? selectedFiles.filter(f => f.printVersion) :
    selectableFiles.filter(f => optionModels?.some(m => m.id === f.id && m.versionId === f.printVersion));
  const configured = !!generator || mode !== 'files' && models.length > 0 && models.length <= 4 &&
    models.length === (model ? 1 : optionModels?.length);
  const preference = configured ? { kind: 'operator' as const } : intent.preference;
  const swatch = chosenSwatch(preference, settings.data);
  const palette: ModelPaletteState = {
    edits: colorEdits, swatches: settings.data?.swatches ?? [], defaultHex: swatch?.hex, busy,
    change(version, slot, edit) {
      setColorEdits(previous => {
        const other = previous.filter(item => item.choice.versionId !== version || (slot !== undefined && item.choice.slot !== slot));
        return edit ? [...other, edit] : other;
      });
    },
  };
  const requestedColors = mode === 'operator' ? [] : colorEdits.filter(({ choice }) =>
    models.some(f => f.id === choice.assetId && f.versionId === choice.versionId) ||
    (!model && !generator && (option?.selected ?? selected).some(item => item.assetId === choice.assetId && item.versionId === choice.versionId)));
  const modelColors: ModelColorChoice[] = requestedColors.map(edit => edit.choice);
  if (configured) for (const file of models) {
    const versionId = file.printVersion!;
    palettes.get(versionId)?.forEach((part, slot) => {
      if (modelColors.length < maxModelColors && !part.suggested && !modelColors.some(c => c.versionId === versionId && c.slot === slot)) {
        modelColors.push({ assetId: file.id, versionId, slot, kind: 'original' });
      }
    });
  }
  const invalidColors = requestedColors.some(({ choice }) => choice.kind === 'swatch' && !chosenSwatch(choice, settings.data));
  const colorSummary = requestedColors.map(({ choice, description, label }) =>
    `${printFiles.find(file => file.id === choice.assetId)?.name} / ${label}: ${description}`);
  const changedSwatch = preference.kind === 'swatch' && !swatch;
  const material = changedSwatch ? 'Choose a color again' : preferenceName(preference, swatch).trim() || 'Describe your material or color';
  const filesById = new Map(selectableFiles.map(file => [file.id, file]));
  const outdatedOption = sourceAccess && option?.selected.some(s => filesById.get(s.assetId)?.versionId !== s.versionId);
  const parts = sourceAccess ? (option?.selected ?? selected).map(({ assetId, versionId, count = 1 }) => {
    const file = filesById.get(assetId);
    if (!file || file.versionId !== versionId) return 'Version unavailable';
    return `${file.relativePath || file.name}${count > 1 ? ` × ${count} per copy` : ''}`;
  }) : [];
  const print = waiting ? 'Loading print options…' : needsChoice ? 'Choose a print option'
    : mode === 'operator' ? 'Operator chooses files'
    : generator ? [generator.name, ...generator.fields.filter(f => generator.exposed.includes(f.key)).map(f =>
      `${f.label}: ${String(draft.values[f.key] ?? f.defaultValue)}${f.unit ? ` ${f.unit}` : ''}`)].join(' · ')
    : model ? modelName(model)
    : [option?.name, ...parts].filter(Boolean).join(' · ') || 'Choose at least one file';
  const quantity = Number.isInteger(intent.quantity) && intent.quantity >= 1 && intent.quantity <= 100
    ? `${intent.quantity} ${intent.quantity === 1 ? 'copy' : 'copies'}` : 'Enter 1–100 copies';
  const summary = [project.name, quantity, print, intent.detail && detailNames[intent.detail],
    configured ? undefined : `${requestedColors.length ? 'Default material' : 'Material'}: ${material}`,
    ...(configured ? requestedColors.map(edit => `${edit.label}: ${edit.description}`) : colorSummary), intent.variantNote?.trim() || option?.variantNote]
    .filter(Boolean).join(' · ');
  const next = mode === 'operator' ? 'An operator will choose the files and review your print.' : 'An operator will review the print.';
  const blocked = busy || generating || (!!generator && (!preview || !!draft.dirty || !palettes.get(preview.id))) ||
    needsChoice || waiting || !project.available || changedFiles || changedSwatch || outdatedOption ||
    invalidColors || modelColors.length > maxModelColors || (configured && models.some(f => !palettes.has(f.printVersion!))) ||
    (mode === 'files' && !selected.length);

  useEffect(() => {
    if (receipt) receiptRef.current?.focus();
  }, [receipt]);

  useEffect(() => {
    if (!generating && focusPreview.current) {
      focusPreview.current = false;
      if (tab === 'request') showPreview();
    }
  }, [generating, tab]);

  function chooseMode(value: string) {
    setChoice(value);
    setError('');
  }

  async function generate() {
    if (!generator || !custom.data || generating) return;
    setChoice(mode);
    setGenerating(true);
    setError('');
    try {
      const result = await apiRequest<ScadPreview>(`${customPath}/preview`, { method: 'POST',
        body: JSON.stringify({ generatorId: generator.id, revision: custom.data.revision, values: draft.values }) });
      focusPreview.current = true;
      updateDraft({ ...draft, preview: result, dirty: false, error: undefined });
      if (preview && result.id !== preview.id) {
        setColorEdits(previous => previous.filter(e => e.choice.versionId !== result.id).map(e =>
          e.choice.versionId !== preview.id ? e : { ...e, choice: { ...e.choice, assetId: result.id, versionId: result.id } }));
      }
    } catch (reason) {
      updateDraft({ ...draft, dirty: true, error: errorMessage(reason) });
    } finally { setGenerating(false); }
  }

  function selectFile(file: CatalogFile, checked: boolean) {
    setVersions(current => {
      const next = new Map(current);
      if (checked && file.versionId) next.set(file.id, file.versionId);
      else next.delete(file.id);
      return next;
    });
  }

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (blocked) return;
    if (!Number.isInteger(intent.quantity) || intent.quantity < 1 || intent.quantity > 100) {
      setError('Quantity must be a whole number from 1 to 100.');
      return;
    }

    setBusy(true);
    setError('');
    try {
      const body = { ...intent, preference, projectId: project.id, ...(notes.trim() ? { notes: notes.trim() } : {}) };
      if (mode === 'operator') {
        const payload: SubmitFulfillment = { ...body, submissionKey: submission.keyFor(body) };
        const { submission: saved } = await apiRequest<{ submission: PendingFulfillment }>('/api/fulfillments', {
          method: 'POST', body: JSON.stringify(payload),
        });
        setReceipt({ target: `submission-${saved.id}`, reference: `Submission ${saved.id.slice(0, 8)}`,
          summary, notes: body.notes, next: saved.withdrawnAt ? 'This request was withdrawn.'
          : saved.printRequestId ? 'Files confirmed. Check the latest status below.' : next });
      } else {
        const payload: SubmitPrintRequest = { ...body, ...(preview ? { previewId: preview.id }
          : option ? { optionId: option.id, optionVersion: option.version }
          : model ? { model: { id: model.id, printVersion: model.printVersion! } } : { selected }),
          ...(modelColors.length && { modelColors }) };
        const result = await apiRequest<RequestResponse>('/api/requests', {
          method: 'POST', body: JSON.stringify({ ...payload, submissionKey: submission.keyFor(payload) }),
        });
        setReceipt({ target: `request-${result.request.id}`, reference: `Request ${result.request.id.slice(0, 8)}`,
          summary, notes: body.notes,
          next: result.request.status === 'requested' ? next : 'Check the latest status below.' });
      }
      submission.clear();
      setVersions(new Map());
      setChoice(null);
      setIntent(defaultIntent);
      setColorEdits([]);
      setDrafts({});
      setNotes('');
    } catch (reason) {
      if (reason instanceof ApiError && (reason.status === 409 || reason.status === 410)) {
        if (generator) {
          updateDraft({ ...draft, dirty: true });
          custom.reload();
        }
        if (option || (model && (reason.code === 'file_unavailable' || reason.status === 410))) setChoice('');
        options.reload();
        settings.reload();
        if (reason.code === 'file_unavailable' || reason.status === 410) {
          try {
            await refreshFiles();
          } catch (refreshError) {
            setError(`Could not refresh this project. Reload before submitting again. ${errorMessage(refreshError)}`);
            return;
          }
        }
      }
      setError(`Could not submit this request: ${errorMessage(reason)}`);
    } finally {
      setBusy(false);
    }
  }

  const requesting = tab === 'request';
  const controls = generator && <Customize generator={generator} draft={draft} change={next => { setChoice(mode); updateDraft(next); }}
    generate={generate} busy={busy} generating={generating} sourceAccess={sourceAccess} showPreview={showPreview} />;
  const customError = custom.error && <p role="alert">Could not load customizable designs: {custom.error}{' '}
    <button type="button" className="text-button" onClick={custom.reload}>Retry designs</button></p>;
  const selecting = requesting && mode === 'files';
  const sources = sourceAccess && printFiles.length > 0 && <details open={selecting}>
    <summary>Source files and downloads</summary>
    {requesting && !selecting && selectableFiles.length > 0 && <p className="small-note">
      To select parts, <button type="button" className="text-button" disabled={busy} onClick={() => chooseMode('files')}>choose exact files</button>.
    </p>}
    <div className="request-file-options">
      {printFiles.map(file => {
        const selectable = file.available && Boolean(file.versionId);
        const selectionLabel = `${file.name}${file.variant ? ` (${file.variant})` : ''}`;
        const downloadUrl = safeSameOriginUrl(file.downloadUrl);
        const inputId = `request-file-${file.id}`;
        return <div className={`request-file-option ${selectable ? '' : 'request-file-option-disabled'}`} key={file.id}>
          <div className="request-file-summary">
            {selecting && <input checked={selectable && versions.get(file.id) === file.versionId}
              disabled={!selectable || busy} id={inputId} onChange={event => selectFile(file, event.target.checked)} type="checkbox" />}
            <label htmlFor={selecting ? inputId : undefined}>
              <strong>{selectionLabel}</strong>
              {file.relativePath && file.relativePath !== file.name && <small>{file.relativePath}</small>}
              <small>{file.fileType.toUpperCase()} · {formatSize(file.size)} · {selectable ? 'Current version' : file.available ? 'No requestable version' : 'Source unavailable'}</small>
            </label>
            {file.available && <div className="request-file-actions">
              <LocalPathControl label="file" path={file.clientPath} />
              {downloadUrl
                ? <a className="button button-small button-outline" href={downloadUrl} download>Download</a>
                : <span className="quiet file-no-download">Download unavailable</span>}
            </div>}
          </div>
          {file.available && <FilePreview file={file} palette={palette} />}
          {requesting && colorEdits.some(edit => edit.choice.versionId === file.versionId) &&
            !requestedColors.some(edit => edit.choice.versionId === file.versionId) &&
            <p className="small-note">Preview only. Select this file to include its colors.</p>}
        </div>;
      })}
    </div>
  </details>;
  return <>
    {operator && <div id="project-manage" role="tabpanel" aria-labelledby="tab-manage" hidden={tab !== 'manage'}>
      <div className="manage-details">{children}</div>
      <div className="manage-options">
        {customError}
        {customMessage && <p role="status">{customMessage}</p>}
        {custom.data && <GeneratorSettings catalog={custom.data} path={customPath} saved={() => {
          setCustomMessage('Customization saved. Review the design in Request.');
          custom.reload();
        }} />}
        <OptionEditor project={project} options={options.data?.items ?? []} revision={options.data?.revision}
          onSaved={() => { if (option) setChoice(''); options.reload(); }} />
        {!options.data && !options.error && <p role="status">Loading print options…</p>}
        {options.error && <p role="alert">Could not load print options: {options.error} <button type="button" onClick={options.reload}>Retry options</button></p>}
      </div>
    </div>}
    <div id="project-overview" role="tabpanel" aria-labelledby="tab-overview" hidden={tab !== 'overview'} tabIndex={0}>
      <div className="detail-layout">
        <div className="detail-main">
          <ProjectPreview project={project} sourceAccess={sourceAccess} busy={busy} chosen={mode === 'files' ? versions : undefined} optionName={option?.name} palette={palette}
            onUsePart={file => {
              if (file.printVersion && mode !== 'files') chooseMode(`model:${file.printVersion}`);
              else { chooseMode('files'); selectFile(file, true); }
              setReceipt(undefined);
              showRequest();
            }} />
          {generators.map(g => <button key={g.id} className="button button-primary" type="button" disabled={busy || generating}
            onClick={() => { chooseMode(`custom:${g.id}`); setReceipt(undefined); showRequest(); }}>
            <SlidersHorizontal size={16} aria-hidden /> Customize {g.name}
          </button>)}
          {tab === 'overview' && sources}
        </div>
        {overview}
      </div>
    </div>
    <div role="tabpanel" id="project-request" aria-labelledby="tab-request" hidden={!requesting}>
    <section className="request-form-card" aria-label="Request this print">
      {receipt ? <div className="print-receipt" role="status" tabIndex={-1} ref={receiptRef}>
        <strong>Print request submitted</strong>
        <small className="quiet">{receipt.reference}</small>
        <p>{receipt.summary}</p>
        {receipt.notes && <p className="notes-text">Notes: {receipt.notes}</p>}
        <p>{receipt.next}</p>
        <Link className="button button-primary" to={`${operator ? '/queue' : '/requests'}#${receipt.target}`}>Track this print</Link>
        <button type="button" className="button button-quiet" onClick={() => { setReceipt(undefined); showRequest(); }}>Request another print</button>
      </div> : <form className={`request-form${generator || (configured && models.length === 1) ? ' single-model' : ''}`} onSubmit={submit}>
          <fieldset className="model-controls" disabled={busy || generating}>
            <ModelPicker groups={groups} selected={model} options={options.data?.items ?? []} generators={generators} mode={needsChoice ? '' : mode}
              canSelectFiles={sourceAccess && selectableFiles.length > 0} choose={chooseMode} disabled={busy || generating} />
            {customError}
            {operator && custom.data && !generators.length && <p className="small-note">Enable a design in Manage → Customizable designs.</p>}
            {options.error && <p role="alert">Could not load print options: {options.error} <button type="button" onClick={options.reload}>Retry options</button></p>}
            {outdatedOption && <p role="alert">The files in this option changed. Reload this project or choose another option.</p>}
          </fieldset>
          {selecting && sources}
          {generator && !preview && <div className="print-model">
            <EmptyDesign busy={generating} /><div className="model-config">{controls}</div>
          </div>}
          {requesting && configured && models.map(file => <PrintModel key={file.versionId} file={file} state={palette}
            showName={!!option} sourceAccess={sourceAccess} onPalette={rememberPalette}
            custom={generator && draft.preview ? { visual, dimensions: draft.preview.dimensions, stale: !!draft.dirty, generating } : undefined}>
            {controls}
          </PrintModel>)}
          {!configured && requestedColors.length > 0 && <div className="requested-colors">
            <strong>Model colors</strong>
            {requestedColors.map(({ choice, hex }, index) => <div key={`${choice.versionId}:${choice.slot}`}>
              <span className="swatch-dot" style={{ backgroundColor: hex }} aria-hidden />
              <span>{colorSummary[index]}</span>
              <button className="text-button" type="button" disabled={busy} aria-label={`Remove ${colorSummary[index]}`}
                onClick={() => palette.change(choice.versionId, choice.slot)}>Remove</button>
            </div>)}
            <small>These choices override the default material and color for the listed parts.</small>
          </div>}
          {changedFiles && <p role="alert">A selected file changed. Select its new version or{' '}
            <button type="button" className="text-button" onClick={() => setVersions(new Map(selected.map(f => [f.assetId, f.versionId])))}>
              remove changed files
            </button>.</p>}
          <div className="request-form print-completion">
            {configured && settings.error && <p role="alert">Available colors couldn’t load. <button type="button"
              onClick={settings.reload}>Retry palette</button></p>}
            {invalidColors && <p role="alert">The palette changed. Reset colors or choose another color.</p>}
            {modelColors.length > maxModelColors && <p role="alert">Choose up to {maxModelColors} model colors per request.</p>}
            <fieldset disabled={busy} className="print-preferences">
              <PrintChoices value={intent} onChange={setIntent} settings={settings} hasModelColors={!!requestedColors.length}
                configureModel={configured} showDetail />
              <label>Notes<textarea maxLength={2000} onChange={(event) => setNotes(event.target.value)} rows={2} value={notes} /></label>
            </fieldset>
            {error && <p className="notice notice-error" role="alert">{error}</p>}
            {!project.available ? <p role="alert">Files unavailable. Ask an operator to restore this project before requesting a print.</p>
              : !configured && <div className="print-summary" aria-label="Request summary" role="group" aria-live="polite">
                <p>{summary}</p>
                {!waiting && !needsChoice && <p>{next}</p>}
              </div>}
            {generator && !blocked && <p className="small-note">Ready to request. We’ll review your design before printing.</p>}
            <button className="button button-primary" disabled={blocked} type="submit">{busy ? 'Submitting…' : 'Submit print request'}</button>
          </div>
        </form>}
    </section>
    </div>
  </>;
}

function ProjectDetail({
  projectId,
  user,
  onBack,
  onMetadataChanged,
}: {
  projectId: string;
  user: User;
  onBack: () => void;
  onMetadataChanged: () => void;
}) {
  const [project, setProject] = useState<ProjectResponse['project'] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [actionError, setActionError] = useState('');
  const [actionMessage, setActionMessage] = useState('');
  const [actionBusy, setActionBusy] = useState(false);
  const [editorKey, setEditorKey] = useState(0);
  const location = useLocation();
  const navigate = useNavigate();
  const [conflict, setConflict] = useState(false);
  const isOperator = user.role === 'operator';
  const title = useRef<HTMLHeadingElement>(null);
  const fileRead = useRef(0);
  const [fileRevision, setFileRevision] = useState(0);

  useEffect(() => {
    if (loading) return;
    title.current?.focus({ preventScroll: true });
    if (window.scrollY) window.scrollTo(0, 0);
  }, [loading]);

  const loadProject = useCallback(async (signal?: AbortSignal) => {
    const read = ++fileRead.current;
    const result = await apiRequest<ProjectResponse>(`/api/catalog/projects/${encodeURIComponent(projectId)}`, { signal });
    if (!signal?.aborted) {
      const stale = read !== fileRead.current;
      setProject(current => current && stale && result.project.metadataVersion !== null
        ? withProjectFiles(result.project, current) : result.project);
    }
  }, [projectId]);

  async function refreshFiles(signal?: AbortSignal) {
    const read = ++fileRead.current;
    onMetadataChanged();
    const { project: updated } = await apiRequest<ProjectResponse>(`/api/catalog/projects/${encodeURIComponent(projectId)}`, { signal });
    if (isOperator && updated.metadataVersion === null) throw new ApiError('Operator access changed. Reload the page.', 403);
    if (!signal?.aborted && read === fileRead.current) {
      setProject(current => current && withProjectFiles(current, updated));
      setFileRevision(read);
    }
  }

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError('');
    setProject(null);
    loadProject(controller.signal)
      .catch((reason: unknown) => {
        if (!controller.signal.aborted) setError(errorMessage(reason));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [loadProject]);

  async function saveMetadata(metadata: MetadataPatch & { metadataVersion: string }) {
    setActionBusy(true);
    setActionError('');
    setActionMessage('');
    try {
      await apiRequest(`/api/catalog/projects/${encodeURIComponent(projectId)}`, {
        method: 'PATCH',
        body: JSON.stringify(metadata),
      });
      onMetadataChanged();
      await loadProject();
      setEditorKey(key => key + 1);
      setActionMessage('Project metadata saved.');
    } catch (reason) {
      if (reason instanceof ApiError && reason.status === 409) {
        onMetadataChanged();
        setConflict(true);
      }
      setActionError(errorMessage(reason));
    } finally {
      setActionBusy(false);
    }
  }

  async function reloadMetadata() {
    setActionBusy(true);
    try {
      await loadProject();
      setEditorKey(key => key + 1);
      setConflict(false);
      setActionError('');
    } catch (reason) {
      setActionError(errorMessage(reason));
    } finally {
      setActionBusy(false);
    }
  }

  if (loading) {
    return <section className="detail-state" aria-live="polite"><span className="spinner" />Loading project…</section>;
  }
  if (error) {
    return (
      <section className="detail-state">
        <h1 tabIndex={-1} ref={title}>Project unavailable</h1>
        <p className="notice notice-error" role="alert">Could not load this project: {error}</p>
        <button className="button button-quiet" onClick={onBack} type="button">Back to projects</button>
      </section>
    );
  }
  if (!project) return null;

  const sourceAccess = isOperator || user.canAccessSourceFiles;
  const canEditFiles = isOperator && project.metadataVersion !== null && project.available &&
    'storageKind' in project && project.storageKind === 'managed';
  const tabs = projectTabs.filter(item => item.id === 'workspace' ? canEditFiles : item.id !== 'manage' || isOperator);
  const params = new URLSearchParams(location.search);
  const tab = tabs.find(item => item.id === params.get('tab'))?.id ?? 'overview';
  function selectTab(id: ProjectTab) {
    if (id !== tab) {
      if (id === 'overview') params.delete('tab');
      else params.set('tab', id);
      navigate({ search: params.toString() }, { replace: true, state: location.state });
    }
    document.getElementById(`tab-${id}`)?.focus();
  }

  return (
    <section className="project-detail" aria-labelledby="detail-title">
      {location.state?.filtered && <button className="back-link" onClick={onBack} type="button"><span aria-hidden="true">←</span> Back to results</button>}
      <div className="detail-heading">
        <div className="project-identity">
          <span className="project-thumbnail" aria-hidden="true">
            {!project.previewUrl && project.files.some(file => file.extension.toLowerCase() === '.scad')
              ? <Box /> : <GalleryPreview url={project.previewUrl} index={0} />}
          </span>
          <h1 id="detail-title" ref={title} tabIndex={-1}>{project.name}</h1>
        </div>
        <div className="section-nav project-tabs" role="tablist" aria-label="Project views">
          {tabs.map(({ id, label, icon: Icon }, index) => <button key={id} id={`tab-${id}`} type="button" role="tab"
            aria-selected={tab === id} aria-controls={`project-${id}`} tabIndex={tab === id ? 0 : -1}
            onClick={() => selectTab(id)} onKeyDown={event => {
              const next = { ArrowRight: (index + 1) % tabs.length, ArrowLeft: (index + tabs.length - 1) % tabs.length,
                Home: 0, End: tabs.length - 1 }[event.key];
              if (next === undefined) return;
              event.preventDefault();
              selectTab(tabs[next].id);
            }}><Icon size={18} aria-hidden />{label}</button>)}
        </div>
      </div>
      <ProjectPrint project={project} fileRevision={fileRevision} sourceAccess={sourceAccess} operator={isOperator} tab={tab}
        showRequest={() => selectTab('request')} refreshFiles={refreshFiles} overview={<ProjectInfo project={project} sourceAccess={sourceAccess} isOperator={isOperator} />}>
          <MetadataEditor key={editorKey} project={project} onSave={saveMetadata} busy={actionBusy}
            conflict={conflict} onReset={() => { setEditorKey(key => key + 1); setActionError(''); setActionMessage(''); }} />
          {(actionError || actionMessage) && (
            <p className={`notice ${actionError ? 'notice-error' : 'notice-success'}`} role={actionError ? 'alert' : 'status'}>
              {actionError || actionMessage}
            </p>
          )}
          {conflict && <button className="button button-outline" disabled={actionBusy} type="button" onClick={() => void reloadMetadata()}>
            Discard draft and reload metadata
          </button>}
          <SourceDiscovery key={project.id} projectId={project.id} request={apiRequest} active={tab === 'manage'} />
      </ProjectPrint>
      {canEditFiles && <div id="project-workspace" role="tabpanel" aria-labelledby="tab-workspace" hidden={tab !== 'workspace'}>
        <ProjectFileEditor project={project} operatorId={user.id} onFilesChanged={refreshFiles} workspaceOpen={tab === 'workspace'} />
      </div>}
    </section>
  );
}

function ProjectInfo({ project, sourceAccess, isOperator }: { project: Project; sourceAccess: boolean; isOperator: boolean }) {
  const otherFiles = project.files.filter(file => !requestableFileTypes.has(file.fileType.toLowerCase()));
  const sourceUrl = project.sourceUrl && /^https?:\/\//i.test(project.sourceUrl) ? project.sourceUrl : undefined;
  return <aside className="detail-aside" aria-label="Project information">
          {project.description && <p className="detail-description">{project.description}</p>}
          {sourceAccess && otherFiles.length > 0 && <section className="files-section" aria-labelledby="files-heading">
            <div className="section-heading">
              <h2 id="files-heading">Other Files</h2>
              <span className="quiet">{otherFiles.length} {otherFiles.length === 1 ? 'file' : 'files'}</span>
            </div>
            <ul className="file-list">
                {otherFiles.map((file) => {
                  const downloadUrl = safeSameOriginUrl(file.downloadUrl);
                  return (
                    <li className={`file-row ${file.available ? '' : 'file-row-unavailable'}`} key={file.id}>
                      <div className="file-icon" aria-hidden="true">{file.fileType.toUpperCase().slice(0, 4)}</div>
                      <div className="file-copy">
                        <strong>{file.name}</strong>
                        {file.relativePath && file.relativePath !== file.name && <span className="file-path">{file.relativePath}</span>}
                        <span className="file-meta">{file.fileType.toUpperCase()} · {formatSize(file.size)}{file.variant ? ` · ${file.variant}` : ''}</span>
                      </div>
                      {file.available
                        ? <div className="file-actions">
                          <LocalPathControl label="file" path={file.clientPath} />
                          {downloadUrl
                            ? <a className="button button-small button-primary" href={downloadUrl} download>Download</a>
                            : <span className="quiet file-no-download">Download unavailable</span>}
                        </div>
                        : <span className="unavailable-label">Source unavailable</span>}
                    </li>
                  );
                })}
              </ul>
          </section>}
          <section className="info-card">
            <div className="info-card-header"><h2>Project info</h2><span className={project.available ? 'availability available' : 'availability unavailable'}>{project.available ? 'Available' : 'Unavailable'}</span></div>
            <dl>
              <div><dt>Category</dt><dd>{[project.category, project.subcategory].filter(Boolean).join(' / ') || 'Uncategorized'}</dd></div>
              {project.designer && <div><dt>Designer</dt><dd>{project.designer}</dd></div>}
              {project.originalName !== project.name && <div><dt>Original title</dt><dd>{project.originalName}</dd></div>}
              {project.license && <div><dt>License</dt><dd>{project.license}</dd></div>}
              {sourceUrl && <div><dt>Source</dt><dd><a href={sourceUrl} rel="noreferrer" target="_blank">{sourceUrl}</a></dd></div>}
              {isOperator && project.notes && <div><dt>Notes</dt><dd className="notes-text">{project.notes}</dd></div>}
            </dl>
            {sourceAccess && <LocalPathControl label="project" path={project.clientPath} />}
            {sourceAccess && project.available && project.files.length === 0 && <p className="quiet small-note">No files are available. Ask an operator to check this project.</p>}
          </section>
          {project.tags && project.tags.length > 0 && (
            <section className="info-card">
              <h2>Tags</h2>
              <div className="tag-list">{project.tags.map((tag) => <span className="tag" key={tag}>{tag}</span>)}</div>
            </section>
          )}
  </aside>;
}

type Session = { user: User; pendingAccounts?: number };

function RoutedApp() {
  const navigate = useNavigate();
  const [user, setUser] = useState<User | null>(null);
  const [pendingCount, setPendingCount] = useState(0);
  const [authLoading, setAuthLoading] = useState(true);
  const [authBusy, setAuthBusy] = useState(false);
  const [authError, setAuthError] = useState('');
  const [connectionError, setConnectionError] = useState('');

  useEffect(() => {
    if (user?.role !== 'operator') return;
    let current: AbortController | undefined;
    function refreshCount() {
      if (document.hidden) return;
      current?.abort();
      current = new AbortController();
      const { signal } = current;
      apiRequest<Session>('/api/auth/me', { signal }).then(result => {
        if (!signal.aborted && user?.id === result.user.id) setPendingCount(result.pendingAccounts ?? 0);
      }).catch(reason => {
        if (!signal.aborted && !(reason instanceof ApiError && reason.status === 401)) {
          console.warn('Could not refresh the pending account count.', errorMessage(reason));
        }
      });
    }
    window.addEventListener('focus', refreshCount);
    const timer = window.setInterval(refreshCount, 60_000);
    return () => {
      current?.abort();
      window.removeEventListener('focus', refreshCount);
      window.clearInterval(timer);
    };
  }, [user]);

  useEffect(() => {
    if (window.location.pathname === '/sign-in') {
      setAuthLoading(false);
      return;
    }
    const controller = new AbortController();
    apiRequest<Session>('/api/auth/me', { signal: controller.signal })
      .then((result) => {
        if (controller.signal.aborted) return;
        setPendingCount(result.pendingAccounts ?? 0);
        setUser(result.user);
      })
      .catch((reason: unknown) => {
        if (controller.signal.aborted) return;
        if (reason instanceof ApiError && reason.status === 401) {
          setUser(null);
          return;
        }
        setConnectionError(`Household service unavailable: ${errorMessage(reason)}`);
      })
      .finally(() => {
        if (!controller.signal.aborted) setAuthLoading(false);
      });
    return () => controller.abort();
  }, []);

  async function login(username: string, password: string, remember = false) {
    setAuthBusy(true);
    setAuthError('');
    setConnectionError('');
    try {
      const result = await apiRequest<Session>('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ username, password, ...(remember && { remember }), ...(user && { resumeUserId: user.id }) }),
      });
      if (user && (user.id !== result.user.id || user.role !== result.user.role ||
          user.canAccessSourceFiles !== result.user.canAccessSourceFiles)) {
        window.location.reload();
        return false;
      }
      if (window.location.pathname === '/sign-in') navigate('/', { replace: true });
      setPendingCount(result.pendingAccounts ?? 0);
      setUser(result.user);
      return true;
    } catch (reason) {
      setAuthError(reason instanceof TypeError ? 'Could not reach Print Pantry. Check your connection and try again.' : errorMessage(reason));
      return false;
    } finally {
      setAuthBusy(false);
    }
  }

  async function logout() {
    setAuthBusy(true);
    setAuthError('');
    try {
      await apiRequest('/api/auth/logout', { method: 'POST', headers: user ? { 'X-Expected-User': user.id } : undefined });
      setUser(null);
      navigate('/');
    } catch (reason) {
      if (reason instanceof ApiError && reason.status === 401) {
        setUser(null);
        navigate('/');
      } else setAuthError(`Could not sign out: ${errorMessage(reason)}`);
    } finally {
      setAuthBusy(false);
    }
  }

  if (authLoading) {
    return <main className="loading-shell" aria-live="polite"><span className="spinner" />Checking household session…</main>;
  }
  if (!user) return <LoginForm onLogin={async (...args) => { await login(...args); }} busy={authBusy}
    error={authError || connectionError} clearError={() => setAuthError('')} />;
  return <SessionGate key={user.id} user={user} busy={authBusy} error={authError}
    resume={password => login(user.username, password)} leave={() => void logout()}>
    <HouseholdWorkspace user={user} logout={logout} authBusy={authBusy} authError={authError}
      pendingCount={pendingCount} onPendingChange={setPendingCount} />
  </SessionGate>;
}

const views = {
  '/': 'library', '/settings': 'printers', '/settings/printers': 'printers', '/settings/materials': 'materials',
  '/settings/library': 'management', '/settings/ai': 'ai-settings', '/import-library': 'library-import', '/library-review': 'library-review',
  '/settings/users': 'users', '/workshop': 'workshop',
  '/manage-library': 'management', '/imports': 'imports', '/requests': 'requests', '/queue': 'requests',
} as const;
type View = typeof views[keyof typeof views];

type PendingAccess = { pendingCount: number; onPendingChange: (count: number) => void };

function WorkspacePage({ view, user, ...pending }: { view: Exclude<View, 'library'>; user: User } & PendingAccess) {
  if (view === 'requests') return <RequestsPage user={user} />;
  if (view === 'imports') return <ImportQueue user={user} />;
  if (user.role !== 'operator') {
    const reason = {
      'ai-settings': 'AI settings require operator access.',
      printers: 'Printer management requires operator access.',
      materials: 'Material management requires operator access.',
      'library-import': 'Library import requires operator access.',
      'library-review': 'Library review requires operator access.',
      management: 'Library management requires operator access.',
      users: 'User management requires operator access.',
      workshop: 'Workshop status requires operator access.',
    }[view];
    return <main className="content-wrap"><p className="notice notice-error" role="alert">{reason}</p><Link to="/">Back to library</Link></main>;
  }
  if (view === 'workshop') return <Workshop />;
  if (view === 'library-review') return <LibraryReviewPage />;
  if (view === 'library-import') return <main className="content-wrap"><LibraryImport request={apiRequest} /></main>;
  return <SettingsPage section={view} operatorId={user.id} {...pending} />;
}

function HouseholdWorkspace({ user, logout, authBusy, authError, pendingCount, onPendingChange }: {
  user: User; logout: () => Promise<void>; authBusy: boolean; authError: string;
} & PendingAccess) {
  const location = useLocation();
  const navigate = useNavigate();
  const projectMatch = matchPath('/projects/:projectId', location.pathname);
  const selectedProjectId = projectMatch?.params.projectId ?? null;
  const activeView = selectedProjectId ? 'library' : Object.entries(views).find(([path]) => path === location.pathname)?.[1];
  const inSettings = activeView === 'management' || activeView === 'library-import' || location.pathname.startsWith('/settings');
  const { searchText, setSearchText, searchTerm, category, fileType, filter, clearFilters, invalidate,
    catalog, catalogLoading, catalogError, catalogEndRef, retry, hasMore, loadMore, rememberProject } =
    useCatalog(activeView === 'library' && !selectedProjectId);

  if (!activeView) return <Navigate to="/" replace />;

  return (
    <div className="app-shell">
      <header className="topbar">
        <Link className="brand" to="/" aria-label="Print Pantry home">
          <span className="brand-mark" aria-hidden="true">P</span>
          <span>Print Pantry</span>
        </Link>
        <nav className="topbar-nav" aria-label="Main navigation">
          <Link className={activeView === 'library' || activeView === 'library-review' ? 'nav-link active' : 'nav-link'} aria-current={selectedProjectId || activeView === 'library-review' ? 'location' : activeView === 'library' ? 'page' : undefined} to="/">Library</Link>
          <Link className={activeView === 'requests' || activeView === 'workshop' ? 'nav-link active' : 'nav-link'}
            aria-current={activeView === 'requests' ? 'page' : activeView === 'workshop' ? 'location' : undefined}
            to={user.role === 'operator' ? '/queue' : '/requests'}>{user.role === 'operator' ? 'Queue' : 'Requests'}</Link>
          <Link className={activeView === 'imports' ? 'nav-link active' : 'nav-link'} aria-current={activeView === 'imports' ? 'page' : undefined} to="/imports">Model links</Link>
          {user.role === 'operator' && <Link className={inSettings ? 'nav-link active' : 'nav-link'}
            aria-current={inSettings ? 'location' : undefined} aria-describedby={pendingCount ? 'pending-access' : undefined}
            to="/settings/printers">Settings{pendingCount > 0 && <span className="pending-users" aria-hidden>{pendingCount}</span>}</Link>}
          {user.role === 'operator' && pendingCount > 0 && <span id="pending-access" className="sr-only">{pendingCount} pending access requests in Users</span>}
        </nav>
        <div className="account-menu">
          <span className="user-avatar" aria-hidden="true">{user.username.slice(0, 1).toUpperCase()}</span>
          <span className="account-name">{user.username}<small>{user.role}</small></span>
          <button className="button button-quiet signout-button" disabled={authBusy} onClick={() => void logout()} type="button">Sign out</button>
        </div>
      </header>

      {authError && <div className="global-notice notice-error" role="alert">{authError}</div>}
      {catalogError && <div className="global-notice notice-error" role="alert">Catalog service unavailable.</div>}

      {activeView !== 'library'
        ? <WorkspacePage view={activeView} user={user} pendingCount={pendingCount} onPendingChange={onPendingChange} />
        : selectedProjectId
        ? <main className="content-wrap">
          <ProjectDetail
            key={selectedProjectId}
            projectId={selectedProjectId}
            user={user}
            onBack={() => location.state?.fromLibrary ? navigate(-1) : navigate('/')}
            onMetadataChanged={invalidate}
          />
        </main>
        : <main className="content-wrap" id="projects">
          <section className="catalog-section" aria-labelledby="catalog-heading">
            <div className="catalog-title-row">
              <div>
                <h1 id="catalog-heading" tabIndex={-1}>Browse projects</h1>
              </div>
              <div className="catalog-actions">
                {user.role === 'operator' && <Link className="button button-outline" to="/library-review">Review names</Link>}
                <Link className="button button-primary" to="/imports#add">{user.role === 'operator' ? 'Add to library' : 'Request from a link'}</Link>
              </div>
            </div>

            <form className="filter-bar" onSubmit={(event) => { event.preventDefault(); filter({ searchTerm: searchText.trim() }); }}>
              <label className="search-field">
                <span aria-hidden="true" className="search-icon">⌕</span>
                <input
                  aria-label="Search projects"
                  placeholder="Search projects, files, and tags…"
                  value={searchText}
                  onChange={(event) => setSearchText(event.target.value)}
                />
                {searchText && <button aria-label="Clear search text" className="clear-search" onClick={() => filter({ searchTerm: '' })} type="button">×</button>}
              </label>
              <label className="filter-select">
                <span className="sr-only">Filter by category</span>
                <select aria-label="Filter by category" onChange={(event) => filter({ category: event.target.value })} value={category}>
                  <option value="">All categories</option>
                  {(catalog?.categories || []).map((item) => <option key={item} value={item}>{item}</option>)}
                </select>
              </label>
              <label className="filter-select">
                <span className="sr-only">Filter by file type</span>
                <select aria-label="Filter by file type" onChange={(event) => filter({ fileType: event.target.value })} value={fileType}>
                  <option value="">All file types</option>
                  {(catalog?.fileTypes || []).map((item) => <option key={item} value={item}>{item.toUpperCase()}</option>)}
                </select>
              </label>
              <button className="button button-primary search-button" type="submit">Search</button>
            </form>

            <div className="result-line">
              <span>{catalog ? `${catalog.total} ${catalog.total === 1 ? 'project' : 'projects'}` : 'Projects'}</span>
              {(searchTerm || category || fileType) && (
                <button className="text-button" onClick={clearFilters} type="button">
                  Clear filters
                </button>
              )}
            </div>

            {catalogError && (
              <div className="catalog-state state-error" role="alert">
                <span className="state-illustration" aria-hidden="true">!</span>
                <h3>We couldn’t reach the library</h3>
                <p>{catalogError}</p>
                <button className="button button-outline" onClick={retry} type="button">Try again</button>
              </div>
            )}
            {catalogLoading && !catalogError && !catalog && (
              <div className="catalog-state" aria-live="polite"><span className="spinner" /><p>Gathering your projects…</p></div>
            )}
            {!catalogLoading && !catalogError && catalog && catalog.items.length === 0 && (
              <div className="catalog-state">
                <span className="state-illustration" aria-hidden="true">⌕</span>
                <h3>{searchTerm || category || fileType ? 'No projects match those filters' : 'Your library is ready for a first project'}</h3>
                <p>{searchTerm || category || fileType ? 'Try a different search or clear the filters.' : 'Have a model in mind?'}</p>
                <Link className="button button-outline" to="/imports#add">{user.role === 'operator' ? 'Add a project' : 'Request from a link'}</Link>
              </div>
            )}
            {!catalogError && catalog && catalog.items.length > 0 && (
              <>
                <div className="project-grid">
                  {catalog.items.map((project, index) => (
                    <ProjectCard key={project.id} project={project} index={index} filtered={!!(searchTerm || category || fileType)}
                      onOpen={() => rememberProject(project.id)}
                      onTag={tag => filter({ searchTerm: tag })} />
                  ))}
                </div>
                <div className="catalog-load-more" ref={catalogEndRef}>
                  {catalogLoading
                    ? <><span className="spinner" /><span role="status">Loading more projects…</span></>
                    : hasMore
                    ? <button className="button button-outline" onClick={loadMore} type="button">Load more</button>
                    : <span>All {catalog.total} projects loaded</span>}
                  <small>{catalog.items.length} of {catalog.total}</small>
                </div>
              </>
            )}
          </section>
          <footer className="app-footer"><span>Print Pantry</span><span>Made with care for makers.</span></footer>
        </main>}
    </div>
  );
}

function App() {
  if (window.location.pathname === '/setup') return <SetupPage />;
  return <BrowserRouter><RoutedApp /></BrowserRouter>;
}

export { App };
