import { useState } from 'react';
import type { FormEvent } from 'react';
import { Link } from 'react-router-dom';
import type { CatalogProjectDetail, ConfirmFulfillment, ImportPage, PendingFulfillment, Printer, PrintOption, PrintRequestSelection, PrintSettings, PrintSwatch } from '@print-pantry/contracts';
import { ApiError, apiRequest, errorMessage, useResource } from './api.js';
import { preferenceName } from './PrintChoices.js';
import { PrinterStatusPanel } from './PrinterStatus.js';

function FileCounts({ project, selected, onChange }: {
  project: Pick<CatalogProjectDetail, 'files'>; selected: PrintRequestSelection[]; onChange: (s: PrintRequestSelection[]) => void;
}) {
  const files = project.files.filter(f => ['mesh', 'source', 'print'].includes(f.fileType) && f.available && f.versionId);
  return <fieldset><legend>Files and counts per print</legend>
    {!files.length && <p role="status">No current printable files. Restore the managed files before confirming.</p>}
    {files.map(f => {
      const item = selected.find(s => s.assetId === f.id && s.versionId === f.versionId);
      const rest = selected.filter(s => s.assetId !== f.id);
      return <div className="file-count" key={f.id}>
        <label><input type="checkbox" checked={!!item} onChange={e => onChange(e.target.checked && f.versionId ? [...rest, { assetId: f.id, versionId: f.versionId, count: 1 }] : rest)} />
          {f.relativePath || f.name}</label>
        {item && <label>Count for {f.name}<input type="number" min={1} max={100} required value={item.count || ''} onChange={e => onChange([...rest, { ...item, count: Number(e.target.value) }])} /></label>}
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
  return { value, edit, reset, save, blocked, canSave: !!draft && !blocked, feedback };
}

const emptyOption = { id: '', name: '', isDefault: false, variantNote: '', selected: [] as PrintRequestSelection[] };

export function OptionEditor({ project, options, revision, onSaved }: {
  project: Pick<CatalogProjectDetail, 'id' | 'files'>; options: PrintOption[]; revision?: number; onSaved: () => void;
}) {
  const draft = useRevisionDraft(emptyOption, revision, onSaved);
  const { id, name, isDefault, variantNote, selected } = draft.value;
  function edit(id: string) {
    const option = options.find(o => o.id === id);
    if (!option) return draft.reset();
    draft.edit({ id, name: option.name, variantNote: option.variantNote ?? '', isDefault: option.isDefault,
      selected: option.selected.filter(s => project.files.some(f => f.id === s.assetId && f.versionId === s.versionId && f.available))
        .map(s => ({ ...s, count: s.count ?? 1 })) });
  }
  async function save(event: FormEvent) {
    event.preventDefault();
    await draft.save(`/api/projects/${encodeURIComponent(project.id)}/print-options${id ? `/${encodeURIComponent(id)}` : ''}`,
      !!id, { name, variantNote, isDefault, selected }, 'this option');
  }
  return <details className="operation-panel"><summary>Manage print options</summary>
    <form className="request-form" onSubmit={save}><fieldset disabled={draft.blocked}>
      <label>Edit option<select value={id} onChange={e => edit(e.target.value)}><option value="">New print option</option>{options.map(o => <option key={o.id} value={o.id}>{o.name}</option>)}</select></label>
      <label>Option name<input required maxLength={100} value={name} onChange={e => draft.edit({ name: e.target.value })} /></label>
      <label>Option description<input value={variantNote} maxLength={500} onChange={e => draft.edit({ variantNote: e.target.value })} /></label>
      <label><input type="checkbox" checked={isDefault} onChange={e => draft.edit({ isDefault: e.target.checked })} />Recommended set</label>
      <FileCounts project={project} selected={selected} onChange={selected => draft.edit({ selected })} />
      <button type="submit" className="button button-primary" disabled={!draft.canSave || !selected.length}>Save print option</button>
    </fieldset></form>
    {draft.feedback}
  </details>;
}

function ConfirmFiles({ item, revision, disabled, onSaved, onConflict }: { item: PendingFulfillment; revision: number; disabled: boolean; onSaved: () => void; onConflict: () => void }) {
  const project = useResource<{project: CatalogProjectDetail}>(`/api/catalog/projects/${encodeURIComponent(item.projectId)}`);
  const options = useResource<{items: PrintOption[]}>(`/api/projects/${encodeURIComponent(item.projectId)}/print-options`);
  const [selected, setSelected] = useState<PrintRequestSelection[]>([]);
  const [option, setOption] = useState<PrintOption>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function confirm(e: FormEvent) {
    e.preventDefault(); setBusy(true); setError('');
    try {
      const body: ConfirmFulfillment = { expectedRevision: revision, projectId: item.projectId, selected,
        ...(option && { optionId: option.id, optionVersion: option.version }) };
      await apiRequest(`/api/fulfillments/${encodeURIComponent(item.id)}`, { method: 'POST', body: JSON.stringify(body) }); onSaved();
    } catch (reason) {
      setError(`Files were not confirmed: ${errorMessage(reason)}. Review current files and try again.`);
      if (reason instanceof ApiError && [409, 410].includes(reason.status)) {
        setOption(undefined); setSelected([]); options.reload(); project.reload();
      }
      onConflict();
    }
    finally { setBusy(false); }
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

export function FulfillmentReview({ item, revision, disabled, onSaved, onConflict }: { item: PendingFulfillment; revision?: number; disabled: boolean; onSaved: () => void; onConflict: () => void }) {
  const [visited, setVisited] = useState(false);
  return <article className="request-card">
    <h3>{item.projectName}</h3><p>Awaiting file selection · {item.print.quantity} requested · {preferenceName(item.print.preference, item.print.swatch)}</p>
    <p>{item.requester.username}{item.print.variantNote && ` · ${item.print.variantNote}`}{item.profileId && ` · Profile ${item.profileId}`}</p>
    {item.notes && <p>{item.notes}</p>}
    {revision !== undefined && <details onToggle={e => { if (e.currentTarget.open) setVisited(true); }}><summary>Review files</summary>
      {visited && <ConfirmFiles item={item} revision={revision} disabled={disabled} onSaved={onSaved} onConflict={onConflict} />}
    </details>}
  </article>;
}

function FarmEntry({ printer, swatch, kind, revision, onChanged }: { printer?: Printer; swatch?: PrintSwatch; kind: 'printer' | 'swatch'; revision: number; onChanged: () => void }) {
  const id = printer?.id ?? swatch?.id;
  const draft = useRevisionDraft({
    name: printer?.name ?? '', material: swatch?.material ?? '', color: swatch?.color ?? '',
    hex: swatch?.hex ?? '#697e69', available: printer?.available ?? swatch?.available ?? true,
  }, revision, onChanged);
  const { name, material, color, hex, available } = draft.value;
  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    await draft.save(`/api/${kind === 'printer' ? 'printers' : 'swatches'}${id ? `/${encodeURIComponent(id)}` : ''}`,
      !!id, kind === 'printer' ? { name, available } : { material, color, hex, available }, kind);
  }
  return <form className="farm-entry" onSubmit={save}><fieldset disabled={draft.blocked}><legend>{printer?.name ?? (swatch ? `${swatch.material} · ${swatch.color}` : `New ${kind}`)}</legend>
    {kind === 'printer' ? <label>Printer name<input name="name" value={name} onChange={e => draft.edit({ name: e.target.value })} required maxLength={100} /></label> : <>
      <label>Material<input name="material" value={material} onChange={e => draft.edit({ material: e.target.value })} required maxLength={100} /></label>
      <label>Color name<input name="color" value={color} onChange={e => draft.edit({ color: e.target.value })} required maxLength={100} /></label>
      <label>Swatch color<input type="color" name="hex" value={hex} onChange={e => draft.edit({ hex: e.target.value })} /></label>
    </>}
    <label><input name="available" type="checkbox" checked={available} onChange={e => draft.edit({ available: e.target.checked })} />Available</label>
    <button disabled={!draft.canSave} className="button button-outline">{id ? 'Save' : 'Add'} {kind}</button>
  </fieldset>{draft.feedback}</form>;
}

export function FarmSettings({ settings, onChanged, refresh = 0 }: { settings: PrintSettings; onChanged: () => void; refresh?: number }) {
  return <>
  {settings.printers.length > 0 && <PrinterStatusPanel printers={settings.printers} refresh={refresh} />}
  <details className="operation-panel"><summary>Printers and palette</summary>
    <h3>Printers</h3>{settings.printers.map(p => <FarmEntry key={p.id} printer={p} kind="printer" revision={settings.revision} onChanged={onChanged} />)}
    <FarmEntry kind="printer" revision={settings.revision} onChanged={onChanged} />
    <h3>Material palette</h3>{settings.swatches.map(s => <FarmEntry key={s.id} swatch={s} kind="swatch" revision={settings.revision} onChanged={onChanged} />)}
    <FarmEntry kind="swatch" revision={settings.revision} onChanged={onChanged} />
  </details>
  </>;
}

export function OwnedImports({ refresh }: { refresh: number }) {
  const [page, setPage] = useState(1);
  const imports = useResource<ImportPage>(`/api/imports?page=${page}&pageSize=12`, refresh);
  return <section className="operation-panel"><h2>From links</h2>
    {imports.error && <p role="alert">{imports.error} <button onClick={imports.reload}>Retry links</button></p>}
    {imports.data?.items.length === 0 && <p>No links submitted. <Link to="/imports#add">Request from a link</Link></p>}
    {imports.data?.items.map(i => <div className="tracking-row" key={i.id}><strong>{i.title || i.source.canonicalUrl}</strong>
      {i.submissions.map(s => <p key={s.id}>{s.intent === 'print' ? `Print · ${s.print?.quantity ?? 1} requested` : 'Save to library only'} · {s.printRequestId ? <Link to={`#request-${s.printRequestId}`}>Request {s.printRequestId}</Link> : i.status === 'imported' && s.intent === 'print' ? 'Awaiting file selection' : i.status.replaceAll('_', ' ')}</p>)}
    </div>)}
    {imports.data && (page > 1 || imports.data.total > imports.data.pageSize) && <nav aria-label="Link pages">
      <button disabled={page === 1} onClick={() => setPage(page - 1)}>Previous links</button> Page {page} <button disabled={page * imports.data.pageSize >= imports.data.total} onClick={() => setPage(page + 1)}>Next links</button>
    </nav>}
  </section>;
}
