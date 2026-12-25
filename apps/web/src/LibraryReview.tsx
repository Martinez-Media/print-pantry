import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { ArrowLeft, Check, Sparkles, Undo2 } from 'lucide-react';
import { reviewLimits, type LibraryReview, type RecentReviews, type ReviewFinding, type SiteAiSettings } from '@print-pantry/contracts';
import { apiRequest, errorMessage, useResource } from './api.js';
import { useCatalog } from './useCatalog.js';
import { useSubmissionKey } from './useSubmissionKey.js';
import './library-review.css';

const base = '/api/library/reviews';
const labels = { title: 'Project title', english: 'English title', file: 'File name', inspect: 'Take a closer look' };
const list = new Intl.ListFormat('en');

function count(n: number, noun: string) {
  return `${n} ${noun}${n === 1 ? '' : 's'}`;
}

function nameChanges(items: ReviewFinding[], applied: boolean) {
  const local = items.filter(f => f.source === 'local');
  const spacing = local.filter(f => f.before.normalize('NFC') !== f.after).length;
  const titles = items.filter(f => f.source === 'ai' && f.kind === 'title').length;
  const files = items.filter(f => f.source === 'ai' && f.kind === 'file').length;
  const translations = items.filter(f => f.kind === 'english').length;
  const changes = [];
  if (spacing) changes.push(`${applied ? 'cleaned' : 'clean'} up the spacing in ${count(spacing, 'name')}`);
  if (local.length > spacing) changes.push(`${applied ? 'updated' : 'update'} the formatting of ${count(local.length - spacing, 'name')}`);
  if (titles) changes.push(`${applied ? 'made' : 'make'} ${count(titles, 'project title')} more specific`);
  if (files) changes.push(`${applied ? 'fixed' : 'fix'} the spelling in ${count(files, 'file name')}`);
  if (translations) changes.push(`${applied ? 'added' : 'add'} ${count(translations, 'English title')}`);
  return `${applied ? 'You' : 'Suggested changes:'} ${list.format(changes)}.`;
}

function ReviewSummary({ review }: { review: LibraryReview }) {
  const applied = review.findings.filter(f => f.state === 'applied');
  const suggestions = review.findings.filter(f => f.state === 'open' && f.kind !== 'inspect');
  const checks = review.findings.filter(f => f.state === 'open' && f.kind === 'inspect').length;
  return <div aria-live="polite" aria-atomic="true">
    {applied.length > 0 && <p>{nameChanges(applied, true)}</p>}
    {suggestions.length > 0 && <p>{nameChanges(suggestions, false)} Choose which suggestions to accept.</p>}
    {checks > 0 && <p>{count(checks, 'item')} {checks === 1 ? 'needs' : 'need'} a closer look. Compare the files before you print.</p>}
    {!review.findings.length && <p>No changes suggested in this review.</p>}
    {review.findings.length > 0 && !applied.length && !suggestions.length && !checks && <p>No names changed in this review.</p>}
    {review.skipped > 0 && <p>Print Pantry skipped the shape check for {count(review.skipped, 'STL file')} because of size or format limits.</p>}
  </div>;
}

export function LibraryReviewPage() {
  const [params, setParams] = useSearchParams();
  const id = params.get('review');
  return <main className="content-wrap legacy-import review-page">
    <Link className="back-link" to="/"><ArrowLeft size={16} /> Library</Link>
    <header className="legacy-heading"><div><h1>Review names</h1>
      <p>Compare files locally. Only the names you accept change in the library. Original files, downloads and print history stay the same.</p></div>
      {id && <Link className="button button-outline" to="/library-review">New review</Link>}
    </header>
    {id ? <SavedReview key={id} id={id} /> :
      <Picker key={params.get('project')} initial={params.get('project')} open={review => setParams({ review })} />}
  </main>;
}

function Picker({ initial, open }: { initial: string | null; open: (id: string) => void }) {
  const { catalog, catalogLoading, catalogError, retry, filter, searchText, setSearchText, loadMore, hasMore } = useCatalog(true);
  const recent = useResource<RecentReviews>(base);
  const [selected, select] = useState<string[]>(initial ? [initial] : []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const key = useSubmissionKey();
  async function compare() {
    setBusy(true); setError('');
    try {
      const result = await apiRequest<LibraryReview>(base, { method: 'POST',
        body: JSON.stringify({ id: key.keyFor(selected), projectIds: selected }) });
      open(result.id);
    } catch (reason) { setError(errorMessage(reason)); }
    finally { setBusy(false); }
  }
  return <div className="review-layout">
    <section>
      <h2>Choose published projects</h2>
      <form className="filter-bar" onSubmit={e => { e.preventDefault(); filter({ searchTerm: searchText.trim() }); }}>
        <label className="search-field"><input aria-label="Find projects to review" placeholder="Search by title, file or tag"
          value={searchText} maxLength={150} onChange={e => setSearchText(e.target.value)} /></label>
        <button className="button button-outline">Search</button>
      </form>
      {catalogError && <p role="alert">{catalogError} <button className="button button-outline" onClick={retry}>Retry</button></p>}
      <ul className="review-picker">{catalog?.items.map(p => {
        const checked = selected.includes(p.id);
        return <li key={p.id}><label><input type="checkbox" checked={checked}
          disabled={busy || !p.available || (!checked && selected.length >= reviewLimits.projects)}
          onChange={() => select(checked ? selected.filter(id => id !== p.id) : [...selected, p.id])} />
          <span><strong>{p.name}</strong><small>#{p.id} · {[p.category, p.subcategory].filter(Boolean).join(' / ') || 'Uncategorized'}</small></span>
          <small>{p.assetCount} {p.assetCount === 1 ? 'file' : 'files'}</small></label></li>;
      })}</ul>
      {catalogLoading ? <p role="status">Loading projects…</p> : !catalogError && !catalog?.items.length && <p>No matching projects.</p>}
      {hasMore && !catalogLoading && <button className="button button-outline" onClick={loadMore}>Load more</button>}
    </section>
    <aside>
      <h2>{selected.length} selected</h2>
      <p>Check names and look for matching files in up to {reviewLimits.projects} projects ({reviewLimits.files} files total). Nothing goes to AI unless you ask.</p>
      <div className="library-management-actions">
        <button className="button button-primary" disabled={busy || !selected.length} onClick={compare}>{busy ? 'Comparing…' : 'Compare locally'}</button>
        <button className="button button-quiet" disabled={busy || !selected.length} onClick={() => select([])}>Clear</button>
      </div>
      {error && <p className="notice notice-error" role="alert">{error}</p>}
      <details className="review-history"><summary>Recent reviews</summary>
      {recent.error && <p role="alert">{recent.error} <button className="button button-outline" onClick={recent.reload}>Retry</button></p>}
      {recent.data?.reviews.length === 0 && <p>No reviews yet.</p>}
      {recent.data?.reviews.map(r => <Link key={r.id} className="review-recent" to={`?review=${r.id}`}>
        {r.projects[0].name}{r.projects.length > 1 && ` + ${r.projects.length - 1} more`}
        <small>{new Date(r.createdAt).toLocaleString()}</small></Link>)}</details>
    </aside>
  </div>;
}

function SavedReview({ id }: { id: string }) {
  const saved = useResource<LibraryReview>(`${base}/${encodeURIComponent(id)}`);
  const settings = useResource<SiteAiSettings>('/api/admin/ai');
  const [changed, setChanged] = useState<LibraryReview>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const review = changed ?? saved.data;
  const provider = settings.data?.providers.find(p => p.id === settings.data?.defaultProviderId && p.hasCredential && p.model);
  function refresh() { setChanged(undefined); setError(''); saved.reload(); settings.reload(); }
  async function command(action: string, input: object) {
    if (busy || !review) return;
    setBusy(true); setError('');
    try {
      setChanged(await apiRequest<LibraryReview>(`${base}/${review.id}/${action}`, { method: 'POST',
        body: JSON.stringify({ expectedRevision: review.revision, ...input }) }));
    } catch (reason) { setError(errorMessage(reason)); }
    finally { setBusy(false); }
  }
  if (saved.error) return <p role="alert">{saved.error} <button className="button button-outline" onClick={refresh}>Retry</button></p>;
  if (!review) return <p role="status">Loading review…</p>;
  const pending = review.ai?.status === 'pending' && Date.now() - Date.parse(review.ai.startedAt) < 120_000;
  const open = review.findings.filter(f => f.state === 'open');
  const reviewed = review.findings.filter(f => f.state !== 'open');
  const renderFinding = (item: ReviewFinding) => <Finding key={item.id} item={item}
    project={review.projects.find(p => p.id === item.projectId)!.name}
    disabled={busy || pending} decide={action => void command('decision', { findingId: item.id, action })} />;
  function generate() {
    if (!provider || !settings.data || !window.confirm(`Send selected project titles, categories, file names and local comparison summaries to ${provider.name} (${provider.model})? No file contents, images, hashes or notes are sent. Usage charges may apply.`)) return;
    void command('ai', { consent: true, providerId: provider.id, settingsRevision: settings.data.revision });
  }
  return <>
    <section className="review-summary" aria-label="Review summary">
      <h2>{count(review.projects.length, 'project')} · {count(review.projects.reduce((n, p) => n + p.files, 0), 'file')}</h2>
      <ReviewSummary review={review} />
      <details><summary>What we checked</summary>
        <p>Print Pantry checked names and looked for matching files.
          {review.compared > 0 && ` It also compared the models in ${count(review.compared, 'STL file')}.`}</p>
        {review.ai?.status === 'ready' && <p>AI review: {review.ai.model} · {count(review.findings.filter(f => f.source === 'ai').length, 'suggestion')}</p>}
        {review.projects.map(p => <p key={p.id}>
          <Link to={`/projects/${p.id}`}>#{p.id} · {p.name}</Link> · {count(p.files, 'file')}</p>)}</details>
      <div className="library-management-actions">
        {!review.ai && (provider && settings.data?.encryptedStorageReady ?
          <button className="button button-primary" disabled={busy} onClick={generate}><Sparkles size={17} /> Get AI suggestions</button>
          : settings.data && <Link to={`/settings/ai?${new URLSearchParams({ returnTo: `/library-review?review=${encodeURIComponent(review.id)}` })}`}>Configure AI</Link>)}
        <button className="button button-outline" disabled={busy} onClick={refresh}>Refresh review</button>
      </div>
      {settings.error && <p role="alert">{settings.error}</p>}
      {busy && <p role="status">Working on this review…</p>}
      {pending && <p role="status">AI is still reviewing your projects. Refresh to check again. Starting another review may cost extra.</p>}
      {!pending && review.ai?.status === 'pending' && <p role="alert">The AI review may have stopped. Refresh before choosing names.</p>}
      {review.ai?.error && <p role="alert" className="notice notice-error">{review.ai.error} You can still use Print Pantry’s checks.</p>}
      {error && <p className="notice notice-error" role="alert">{error} Refresh to see what was saved.</p>}
    </section>
    {open.length > 0 && <h2>{open.length} to review</h2>}
    {open.map(renderFinding)}
    {reviewed.length > 0 && <h2>Already reviewed</h2>}
    {reviewed.map(renderFinding)}
  </>;
}

function explanation(item: ReviewFinding) {
  if (item.source === 'ai') {
    if (item.kind === 'inspect' && /\b(?:triangle records|bounding-box spans)\b/i.test(item.reason)) {
      const check = item.reason.match(/(?:^|[.!?] )(Check (?:whether|the|if) .+)$/u);
      if (check) return check[1];
    }
    return item.reason;
  }
  if (item.kind !== 'inspect') {
    if (item.before.normalize('NFC') === item.after) return 'The name looks the same, but the way special characters are stored can affect searches.';
    return item.before.includes('+') && !item.after?.includes('+')
      ? 'Spaces make the words easier to read than plus signs.'
      : 'Consistent spacing makes the name easier to read.';
  }
  // Saved reviews retain the original comparison descriptions.
  if (item.reason.startsWith('Identical file hashes.')) return 'These files match exactly. Check the other files and print settings before choosing a copy.';
  if (item.reason.startsWith('Identical binary STL')) return 'The models match, but the projects may differ. Compare the other files and print settings before choosing a copy.';
  if (item.reason.startsWith('Same STL bounding-box')) return 'These models have the same overall measurements, but the files describe them differently. Check the size and version in your slicer. STL files don’t specify units.';
  return item.reason;
}

function Finding({ item, project, disabled, decide }: {
  item: ReviewFinding; project: string; disabled: boolean; decide: (action: 'apply' | 'dismiss' | 'undo') => void;
}) {
  const applied = item.state === 'applied';
  const reason = explanation(item);
  return <article className="legacy-project review-finding" aria-label={`${labels[item.kind]} for ${project}`}>
    <header><h3><Link to={`/projects/${item.projectId}`}>{project}</Link> · {labels[item.kind]}</h3>
      <small>{item.source === 'ai' ? 'AI suggestion' : 'Print Pantry'}</small></header>
    {item.after && <dl><div><dt>Original</dt><dd>{item.before}</dd></div><div><dt>{applied ? 'Applied in this review' : 'Suggested'}</dt><dd>{item.after}</dd></div></dl>}
    <p>{reason}</p>
    {item.after && item.kind !== 'file' && item.state === 'open' && <small>This title appears when your library is set to English.</small>}
    <details><summary>{item.kind === 'inspect' ? 'What to compare' : 'Why this name?'}</summary>
      {item.kind === 'inspect' && reason !== item.reason && <p>{item.reason}</p>}
      <ul>{item.evidence.map((line, i) => <li key={i}>{line}</li>)}</ul></details>
    <div className="library-management-actions">
      {item.state === 'open' ? <>
        {item.after && <button className="button button-primary" disabled={disabled} onClick={() => {
          if (item.kind !== 'english' || window.confirm(`Confirm the translation before applying it:\n${item.before}\n→ ${item.after}\n\nThe original title will be retained.`)) decide('apply');
        }}><Check size={16} /> {item.kind === 'english' ? 'Review translation' : 'Use this name'}</button>}
        <button className="button button-outline" disabled={disabled} onClick={() => decide('dismiss')}>{item.after ? 'Keep original name' : 'Mark reviewed'}</button>
      </> : <><span role="status">{{ applied: 'Applied', dismissed: 'Reviewed without changes', undone: 'Undone' }[item.state]}</span>
        {item.state === 'applied' && <button className="button button-outline" disabled={disabled} onClick={() => decide('undo')}><Undo2 size={16} /> Undo</button>}</>}
    </div>
  </article>;
}
