import { useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { Box, Files, History, MessageSquare, Pencil, Plus } from 'lucide-react';
import { Link } from 'react-router-dom';
import type { CatalogProjectDetail, ConfirmFulfillment, PendingFulfillment, Printer, PrintOption, PrintReceipt, PrintRequestSelection, PrintSwatch } from '@print-pantry/contracts';
import { ApiError, apiRequest, errorMessage, useResource } from './api.js';
import { preferenceName } from './PrintChoices.js';
import { GalleryPreview } from './ProjectPreview.js';
import { detailNames } from '@print-pantry/contracts';

function FileCounts({ project, selected, onChange, thumbnails = false }: {
  project: Pick<CatalogProjectDetail, 'files'>; selected: PrintRequestSelection[]; onChange: (s: PrintRequestSelection[]) => void;
  thumbnails?: boolean;
}) {
  const files = project.files.filter(f => ['mesh', 'source', 'print'].includes(f.fileType) && f.available && f.versionId);
  return <fieldset><legend>Files and counts per print</legend>
    {!files.length && <p role="status">No current printable files. Restore the managed files before confirming.</p>}
    {files.map((f, index) => {
      const item = selected.find(s => s.assetId === f.id && s.versionId === f.versionId);
      const rest = selected.filter(s => s.assetId !== f.id);
      return <div className="file-count" key={f.id}>
        <label><input type="checkbox" checked={!!item} onChange={e => onChange(e.target.checked && f.versionId ? [...rest, { assetId: f.id, versionId: f.versionId, count: 1 }] : rest)} />
          {thumbnails && <span className="option-thumb" aria-hidden><GalleryPreview url={f.previewUrl} index={index} /></span>}
          <span>{f.relativePath || f.name}{thumbnails && <small aria-hidden>{f.extension.replace(/^\./, '').toUpperCase()}</small>}</span></label>
        {item && <label>Count<span className="sr-only"> for {f.name}</span><input type="number" min={1} max={100} required value={item.count || ''} onChange={e => onChange([...rest, { ...item, count: Number(e.target.value) }])} /></label>}
      </div>;
    })}
  </fieldset>;
}

function useRevisionDraft<T>(current: T, revision: number | undefined, refresh: () => void) {
  const [draft, setDraft] = useState<{ value: T; base: number; conflict?: boolean }>();
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const stale = draft && (draft.conflict || (revision !== undefined && draft.base !== revision));
  const blocked = busy || revision === undefined || stale;
  const value = draft?.value ?? current;
  function edit(changes: Partial<T>) {
    if (revision === undefined || blocked) return;
    setMessage('');
    setDraft({ base: draft?.base ?? revision, value: { ...value, ...changes } });
  }
  function reset() {
    setDraft(undefined);
    setMessage('');
  }
  async function save(path: string, update: boolean, body: object, label: string) {
    if (blocked || !draft) return;
    setBusy(true); setMessage('');
    try {
      await apiRequest(path, {
        method: update ? 'PUT' : 'POST', body: JSON.stringify({ ...body, expectedRevision: draft.base }),
      });
      reset(); setMessage('Saved.'); refresh();
    } catch (reason) {
      if (reason instanceof ApiError && reason.status === 409 && reason.currentRevision !== undefined) {
        setDraft({ ...draft, conflict: true });
        refresh();
      } else setMessage(`Could not save ${label}: ${errorMessage(reason)}`);
    } finally { setBusy(false); }
  }
  const feedback = stale && draft ? <p role="alert">
    Settings changed while you were editing. Review the latest values before making another change.{' '}
    {revision !== undefined && revision !== draft.base
      ? <button type="button" onClick={reset}>Discard draft and load latest</button>
      : <button type="button" disabled={revision === undefined} onClick={refresh}>Refresh settings</button>}
  </p> : message && <p role="status">{message}</p>;
  return { value, edit, reset, save, blocked, editing: !!draft, canSave: !!draft && !blocked, feedback };
}

const emptyOption = { id: '', name: '', isDefault: false, variantNote: '', selected: [] as PrintRequestSelection[] };

export function OptionEditor({ project, options, revision, onSaved }: {
  project: Pick<CatalogProjectDetail, 'id' | 'files'>; options: PrintOption[]; revision?: number; onSaved: () => void;
}) {
  const draft = useRevisionDraft(emptyOption, revision, onSaved);
  const { id, name, isDefault, variantNote, selected } = draft.value;
  const files = new Map(project.files.map(file => [file.id, file]));
  function edit(option: PrintOption) {
    draft.edit({ id: option.id, name: option.name, variantNote: option.variantNote ?? '', isDefault: option.isDefault,
      selected: option.selected.filter(s => project.files.some(f => f.id === s.assetId && f.versionId === s.versionId && f.available))
        .map(s => ({ ...s, count: s.count ?? 1 })) });
  }
  async function save(event: FormEvent) {
    event.preventDefault();
    await draft.save(`/api/projects/${encodeURIComponent(project.id)}/print-options${id ? `/${encodeURIComponent(id)}` : ''}`,
      !!id, { name, variantNote, isDefault, selected }, 'this option');
  }
  const showEditor = draft.editing || (revision !== undefined && !options.length);
  return <section aria-label="Print options">
    <div className="manage-heading">
      <h2>Print options</h2>
      {!showEditor && revision !== undefined && <button className="button button-outline" type="button" onClick={() => draft.edit(emptyOption)}>
        <Plus size={16} aria-hidden />Add print option
      </button>}
    </div>
    {options.map(option => <div className="saved-option" key={option.id}>
      <div className="option-summary">
        <strong>{option.name}</strong>
        {option.isDefault && <span className="option-recommended">Recommended</span>}
        {!option.available && <span className="source-warning">Check file versions</span>}
        <button className="button button-quiet" type="button" aria-label={`Edit ${option.name}`}
          disabled={draft.blocked || draft.editing} onClick={() => edit(option)}><Pencil size={15} aria-hidden />Edit</button>
      </div>
      {option.variantNote && <p>{option.variantNote}</p>}
      <ul>{option.selected.map(item => {
        const file = files.get(item.assetId);
        return <li key={item.assetId}>{file?.relativePath || file?.name || 'Missing file'} × {item.count ?? 1}
          {(!file?.available || file.versionId !== item.versionId) && ' · Unavailable version'}</li>;
      })}</ul>
    </div>)}
    {showEditor && <form className="request-form" onSubmit={save}><fieldset disabled={draft.blocked}>
      <legend>{id ? 'Edit print option' : 'New print option'}</legend>
      <label>Option name<input required maxLength={100} value={name} onChange={e => draft.edit({ name: e.target.value })} /></label>
      <label>Option description<input value={variantNote} maxLength={500} onChange={e => draft.edit({ variantNote: e.target.value })} /></label>
      <label><input type="checkbox" checked={isDefault} onChange={e => draft.edit({ isDefault: e.target.checked })} />Recommended set</label>
      <FileCounts project={project} selected={selected} thumbnails onChange={selected => draft.edit({ selected })} />
      <div className="form-actions">
        <button type="submit" className="button button-primary" disabled={!draft.canSave || !selected.length || !name.trim()}>Save print option</button>
        {draft.editing && <button type="button" className="button button-quiet" onClick={draft.reset}>Cancel</button>}
      </div>
    </fieldset></form>}
    {draft.feedback}
  </section>;
}

type ReviewActions = {
  disabled: boolean;
  onSaved: (requestId: string) => void;
  onConflict: (reason: string) => void;
  onBusy?: (busy: boolean) => void;
};

function ConfirmFiles({ item, revision, disabled, onSaved, onConflict, onBusy }: ReviewActions & { item: PendingFulfillment; revision: number }) {
  const project = useResource<{project: CatalogProjectDetail}>(`/api/catalog/projects/${encodeURIComponent(item.projectId)}`);
  const options = useResource<{items: PrintOption[]}>(`/api/projects/${encodeURIComponent(item.projectId)}/print-options`);
  const [selected, setSelected] = useState<PrintRequestSelection[]>([]);
  const [option, setOption] = useState<PrintOption>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function confirm(e: FormEvent) {
    e.preventDefault();
    if (disabled || busy || !selected.length) return;
    setBusy(true); onBusy?.(true); setError('');
    try {
      const body: ConfirmFulfillment = { expectedRevision: revision, projectId: item.projectId, selected,
        ...(option && { optionId: option.id, optionVersion: option.version }) };
      const { request } = await apiRequest<{ request: { id: string } }>(`/api/fulfillments/${encodeURIComponent(item.id)}`, {
        method: 'POST', body: JSON.stringify(body),
      });
      onSaved(request.id);
    } catch (reason) {
      setError(`Files were not confirmed: ${errorMessage(reason)}. Review current files and try again.`);
      if (reason instanceof ApiError && [409, 410].includes(reason.status)) {
        setOption(undefined); setSelected([]); options.reload(); project.reload();
      }
      if (!(reason instanceof ApiError && reason.status === 401)) onConflict(errorMessage(reason));
    }
    finally { setBusy(false); onBusy?.(false); }
  }
  return <form className="request-form" onSubmit={confirm}><fieldset disabled={busy || disabled}>
    <label>Use a print option<select aria-label="Use a print option" value={option?.id ?? ''} onChange={e => {
      const choice = options.data?.items.find(o => o.id === e.target.value);
      setOption(choice); setSelected(choice?.selected.map(s => ({ ...s, count: s.count ?? 1 })) ?? []);
    }}>
      <option value="">Choose files individually</option>{options.data?.items.filter(o => o.available).map(o => <option key={o.id} value={o.id}>{o.name}</option>)}
    </select></label>
    {options.error && <p role="alert">{options.error} <button type="button" onClick={options.reload}>Retry options</button></p>}
    {project.error && <p role="alert">{project.error} <button type="button" onClick={project.reload}>Retry files</button></p>}
    {project.data && <FileCounts project={project.data.project} selected={selected} onChange={s => { setSelected(s); setOption(undefined); }} />}
    {error && <p role="alert">{error}</p>}
    <button className="button button-primary" disabled={!project.data || !selected.length}>Confirm files</button>
  </fieldset></form>;
}

export function formatDate(value?: string | null): string | undefined {
  if (!value) return undefined;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return undefined;
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(date);
}

export function JobHeader({ item, reference, quantity, color, children }: {
  item: Pick<PrintReceipt, 'projectId' | 'projectName' | 'requester' | 'createdAt' | 'notes'>;
  reference: string; quantity: number; color: string; children: ReactNode;
}) {
  const [failed, setFailed] = useState<string>();
  const project = item.projectId;
  const name = item.projectName || 'Project request';
  return <div className="job-summary">
    <span className="job-preview" aria-hidden="true">
      {project && project !== failed
        ? <img alt="" src={`/api/catalog/projects/${encodeURIComponent(project)}/preview?renderer=4`}
          loading="lazy" decoding="async" onError={() => setFailed(project)} />
        : <Box />}
    </span>
    <div>
      <h3>{project ? <Link to={`/projects/${encodeURIComponent(project)}`}>{name}</Link> : name}</h3>
      <p>{quantity} {quantity === 1 ? 'copy' : 'copies'} · <span>{color}</span></p>
      <p className="quiet">{item.requester.username} · <time dateTime={item.createdAt}>{formatDate(item.createdAt)}</time> · {reference}</p>
    </div>
    {children}
    {item.notes && <p className="job-note notes-text"><MessageSquare size={16} aria-hidden />
      <span><span className="sr-only">Requester note: </span>{item.notes}</span></p>}
  </div>;
}

export function FulfillmentReview({ item, revision, userId, linked, onWithdraw, ...actions }: ReviewActions & {
  item: PendingFulfillment | PrintReceipt; revision?: number; userId?: string; linked?: boolean;
  onWithdraw?: (id: string) => Promise<void>;
}) {
  const [visited, setVisited] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const status = 'importStatus' in item ? item.importStatus : null;
  const closed = item.withdrawnAt || status === 'declined' || status === 'canceled';
  const waiting = item.importId && status && status !== 'imported';
  const next = status === 'submitted' ? 'An operator will review the link before choosing files.'
    : status === 'awaiting_files' ? 'An operator will add the model files.'
    : status === 'ready_for_review' ? 'An operator will review the model before publishing it.'
    : 'After publication, an operator will choose the files.';
  const label = item.withdrawnAt ? 'Withdrawn' : status === 'declined' ? 'Link declined' : status === 'canceled' ? 'Import canceled'
    : waiting ? 'Awaiting import' : 'Awaiting file selection';
  const canWithdraw = !closed && !item.printRequestId && item.requester.id === userId && onWithdraw;
  return <article className="request-card" tabIndex={-1} id={`submission-${item.id}`} data-linked={linked || undefined}
    aria-label={`${item.projectName} · Submission ${item.id.slice(0, 8)}`}>
    <JobHeader item={item} reference={`Submission ${item.id.slice(0, 8)}`} quantity={item.print.quantity}
      color={preferenceName(item.print.preference, item.print.swatch)}>
      <div className="job-stage">
        <strong>{label}</strong>
        <p>{item.withdrawnAt ? `Withdrawn on ${formatDate(item.withdrawnAt)}.`
          : closed ? 'This print won’t go ahead.'
          : waiting ? next
          : revision === undefined ? 'An operator will choose the files and review your print.'
          : 'Choose the files before approving this print.'}</p>
      </div>
    </JobHeader>
    {item.print.detail && item.print.detail !== 'operator' && <p>Detail: {detailNames[item.print.detail]}</p>}
    {item.print.variantNote && <p>{item.print.variantNote}</p>}
    {item.profileId && <p>Profile {item.profileId}</p>}
    {waiting && !closed && revision !== undefined && <Link to="/imports">Review model links</Link>}
    {(revision === undefined || !('intent' in item)) && <details className="request-history job-disclosure">
      <summary><History size={16} aria-hidden />Request history</summary>
      <ol aria-label="Print timeline">
        <li>{item.importId ? 'Print requested by link' : 'Print submitted'} · <time dateTime={item.createdAt}>{formatDate(item.createdAt)}</time></li>
        {item.importId && !waiting && !closed && <li>Model imported</li>}
        <li>Current status: {label}</li>
      </ol>
    </details>}
    {!closed && revision !== undefined && 'intent' in item && <details className="job-disclosure" onToggle={e => { if (e.currentTarget.open) setVisited(true); }}>
      <summary><Files size={16} aria-hidden />Review files</summary>
      {visited && <ConfirmFiles item={item} revision={revision} {...actions} />}
    </details>}
    {canWithdraw && (confirm ? <div className="request-actions" role="group" aria-label="Confirm withdrawal">
      <p>Withdraw your print of {item.projectName}? Only your print will stop. The model, shared import and other requests won’t change.</p>
      <button className="button button-primary" disabled={actions.disabled} onClick={() => void onWithdraw(item.id)}>Confirm withdrawal</button>
      <button className="button button-quiet" disabled={actions.disabled} onClick={() => setConfirm(false)}>Keep request</button>
    </div> : <button className="button button-quiet" disabled={actions.disabled} onClick={() => setConfirm(true)}>Withdraw request</button>)}
  </article>;
}

export function FarmEntry({ printer, swatch, kind, revision, onChanged }: { printer?: Printer; swatch?: PrintSwatch; kind: 'printer' | 'swatch'; revision: number; onChanged: () => void }) {
  const id = printer?.id ?? swatch?.id;
  const draft = useRevisionDraft({
    name: printer?.name ?? '', model: printer?.model ?? 'other', material: swatch?.material ?? '', color: swatch?.color ?? '',
    hex: swatch?.hex ?? '#697e69', available: printer?.available ?? swatch?.available ?? true,
  }, revision, onChanged);
  const { name, model, material, color, hex, available } = draft.value;
  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    await draft.save(`/api/${kind === 'printer' ? 'printers' : 'swatches'}${id ? `/${encodeURIComponent(id)}` : ''}`,
      !!id, kind === 'printer' ? { name, model, available } : { material, color, hex, available }, kind);
  }
  return <form className="farm-entry" onSubmit={save}><fieldset disabled={draft.blocked}><legend>{printer?.name ?? (swatch ? `${swatch.material} · ${swatch.color}` : `New ${kind}`)}</legend>
    {kind === 'printer' ? <>
      <label>Printer name<input name="name" value={name} onChange={e => draft.edit({ name: e.target.value })} required maxLength={100} /></label>
      <label>Printer model<select value={model} onChange={e => draft.edit({ model: e.target.value === 'x1c' ? 'x1c' : 'other' })}>
        <option value="other">Other (original files)</option>
        <option value="x1c">Bambu Lab X1 Carbon</option>
      </select></label>
    </> : <>
      <label>Material<input name="material" value={material} onChange={e => draft.edit({ material: e.target.value })} required maxLength={100} /></label>
      <label>Color name<input name="color" value={color} onChange={e => draft.edit({ color: e.target.value })} required maxLength={100} /></label>
      <label>Swatch color<input type="color" name="hex" value={hex} onChange={e => draft.edit({ hex: e.target.value })} /></label>
    </>}
    <label><input name="available" type="checkbox" checked={available} onChange={e => draft.edit({ available: e.target.checked })} />{kind === 'printer' ? 'Available for jobs' : 'Available for requests'}</label>
    <button disabled={!draft.canSave} className="button button-outline">{id ? 'Save' : 'Add'} {kind}</button>
  </fieldset>{draft.feedback}</form>;
}
