import { useEffect, useEffectEvent, useState } from 'react';
import { ExternalLink, Plus, Search } from 'lucide-react';
import type { ProjectSources, SourceDiscoveryPreview } from '@print-pantry/contracts';

type Request = <T>(path: string, init?: RequestInit) => Promise<T>;

export function SourceDiscovery({ projectId, request, active }: { projectId: string; request: Request; active?: boolean }) {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(true);
  const [retry, setRetry] = useState(0);
  const [loadError, setLoadError] = useState('');
  const [links, setLinks] = useState<string[]>([]);
  const [manual, setManual] = useState('');
  const [preview, setPreview] = useState<SourceDiscoveryPreview | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState('');
  const base = `/api/catalog/projects/${encodeURIComponent(projectId)}/source-discovery`;
  const visible = active ?? open;
  const pendingUrl = preview && !preview.appliedAt
    ? preview.candidates.flatMap(candidate => candidate.evidence).find(entry => entry.manual)?.url : undefined;
  const receive = useEffectEvent((result: ProjectSources) => {
    setLinks(result.links);
    // A fresh read must not silently switch the preview under an operator's selections.
    if ((!pendingUrl && !selected.length) || (result.preview?.id === preview?.id && result.preview?.appliedAt)) {
      apply(result.preview);
    }
  });
  useEffect(() => {
    if (!visible || busy) return;
    const controller = new AbortController();
    setLoading(true);
    setLoadError('');
    request<ProjectSources>(base, { signal: controller.signal }).then(result => {
      if (controller.signal.aborted) return;
      if (!Array.isArray(result.links)) throw new Error('Could not read source links. Refresh the page.');
      receive(result);
    }).catch(reason => {
      if (controller.signal.aborted) return;
      setLoadError(reason instanceof Error ? reason.message : 'Could not load source links.');
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [base, visible, busy, request, retry]);
  function apply(next: SourceDiscoveryPreview | null) {
    setPreview(next);
    setSelected([]);
  }
  async function run(operation: () => Promise<void>) {
    setBusy(true);
    setSaved(false);
    setError('');
    try { await operation(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : 'Source discovery failed. Retry or discover again.'); }
    finally { setBusy(false); }
  }
  function discover(url?: string) {
    void run(async () => {
      const next = await request<SourceDiscoveryPreview>(url ? `${base}/manual` : base,
        { method: 'POST', ...(url && { body: JSON.stringify({ url }) }) });
      apply(next);
      if (url) setManual('');
    });
  }
  const candidates = preview?.candidates.filter(candidate => !candidate.alreadyAssociated && !preview.appliedAt) ?? [];
  const blocked = busy || loading || !!loadError;
  return <section className="source-discovery" aria-label="Project source recovery">
    {active === undefined && <button className="button button-outline" type="button" disabled={busy} aria-expanded={open}
      onClick={() => setOpen(!open)}>{open ? 'Hide source links' : 'Manage sources'}</button>}
    {visible && <>
      <div className="manage-heading">
        <h2>Source links</h2>
        <button className="button button-quiet" disabled={blocked} type="button" onClick={() => discover(pendingUrl)}>
          <Search size={16} aria-hidden />{preview ? 'Discover again' : 'Discover links'}
        </button>
      </div>
      {loadError && <p className="notice notice-error" role="alert">{loadError}{' '}
        <button className="text-button" type="button" onClick={() => setRetry(value => value + 1)}>Reload links</button></p>}
      {error && <p className="notice notice-error" role="alert">{error}</p>}
      {(loading || busy) && <p role="status">Working on source discovery…</p>}
      {!blocked && !links.length && !preview && !error && <p className="quiet">No linked sources for duplicate checks.</p>}
      {links.length > 0 && <ul className="linked-sources">{links.map(url => <li key={url}>
        {/^https?:\/\//i.test(url) ? <a href={url} target="_blank" rel="noreferrer">{url} <ExternalLink size={14} aria-hidden /></a> : url}
      </li>)}</ul>}
      <form className="manual-source" onSubmit={event => { event.preventDefault(); discover(manual.trim()); }}>
        <input aria-label="New source URL" type="url" required maxLength={2048} placeholder="https://…" value={manual}
          disabled={blocked} onChange={event => setManual(event.target.value)} />
        <button type="submit" className="button button-outline" disabled={!manual.trim() || blocked}><Plus size={16} aria-hidden />Add source</button>
      </form>
      <p className="small-note quiet">Discovery checks saved details and files offline.</p>
      {preview && <>
        {saved && <p className="notice notice-success" role="status">Source links saved for duplicate checks.</p>}
        {preview.issues.length > 0 && <div className="notice" role="status"><strong>Discovery issues ({preview.issues.length})</strong>
          <ul>{preview.issues.map((issue, index) => <li key={index}>
            {issue.relativePath ? `${issue.relativePath}: ` : ''}{issue.message}
          </li>)}</ul>
        </div>}
        {!candidates.length && !preview.appliedAt && <p>No new model links found.</p>}
        {candidates.length > 0 && <ul className="source-candidates">{candidates.map((candidate) => <li key={candidate.id}>
            <label className="source-candidate-choice">
              <input type="checkbox" checked={selected.includes(candidate.id)} disabled={blocked}
                onChange={(event) => setSelected((previous) => event.target.checked ? [...previous, candidate.id] : previous.filter((id) => id !== candidate.id))} />
              <span>{candidate.source.canonicalUrl}</span>
            </label>
            <p className="small-note"><a href={candidate.source.url} target="_blank" rel="noreferrer"
              aria-label={`Open source ${candidate.source.canonicalUrl} in a new tab`}>Open source</a>
              {candidate.source.modelId && ` · ${candidate.source.provider} model ${candidate.source.modelId}`}
            </p>
            {candidate.conflicting && <p className="notice notice-error">These links point to different models on the same site. Check each link before approving. Nothing is merged automatically.</p>}
            <ul className="small-note quiet">{candidate.evidence.map((evidence, index) => <li key={index}>
              {evidence.manual ? 'Added manually' : evidence.relativePath ?? 'Existing catalog source URL'}{evidence.profileId && ` · profile ${evidence.profileId}`}
              {evidence.url !== candidate.source.canonicalUrl && <span className="source-evidence-url">{evidence.url}</span>}
            </li>)}</ul>
          </li>)}</ul>}
        {preview.appliedAt && <details><summary>Last discovery results</summary>
          <ul>{preview.candidates.map(candidate => <li key={candidate.id}>{candidate.source.canonicalUrl} · {
            candidate.alreadyAssociated || preview.approvedCandidateIds.includes(candidate.id) ? 'Linked' : 'Not selected'}</li>)}</ul>
        </details>}
        {candidates.length > 0 && <button className="button button-primary" type="button"
          disabled={blocked || selected.length === 0} onClick={() => void run(async () => {
            const approved = await request<SourceDiscoveryPreview>(`${base}/${encodeURIComponent(preview.id)}/apply`,
              { method: 'POST', body: JSON.stringify({ candidateIds: selected }) });
            apply(approved);
            setSaved(true);
          })}>
          Approve selected links ({selected.length})
        </button>}
      </>}
    </>}
  </section>;
}
