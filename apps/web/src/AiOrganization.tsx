import { lazy, Suspense, useEffect, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { Eye, RefreshCw, Settings, Sparkles, X } from 'lucide-react';
import type { LegacyImportSession, SiteAiSettings } from '@print-pantry/contracts';
import type { MeshGeometry } from './MeshViewer.js';

const InteractiveMesh = lazy(() => import('./MeshViewer.js'));
type Request = <Result>(path: string, init?: RequestInit) => Promise<Result>;
type Render = { fileId: string; data: string; name: string };

export function AiOrganization({ session, request, disabled, onSession, onBusyChange, actions }: {
  session: LegacyImportSession; request: Request; disabled: boolean; onSession: (next: LegacyImportSession) => void;
  onBusyChange?: (busy: boolean) => void; actions?: ReactNode;
}) {
  const [settings, setSettings] = useState<SiteAiSettings | null>(null);
  const [settingsError, setSettingsError] = useState('');
  const [settingsRevision, setSettingsRevision] = useState(0);
  const [activity, setActivity] = useState<'generation' | 'preview' | null>(null);
  const [error, setError] = useState('');
  const [fileId, setFileId] = useState('');
  const [geometry, setGeometry] = useState<MeshGeometry | null>(null);
  const [renders, setRenders] = useState<Render[]>([]);
  const requestId = useRef<string | null>(null);
  const settingsPath = `/settings/ai?returnTo=${encodeURIComponent(`/import-library?session=${session.id}`)}`;
  const files = session.projects.flatMap((project) => project.files.filter((file) => /\.(stl|3mf)$/i.test(file.originalPath)).map((file) => ({ ...file, projectKey: project.key, label: `${project.name} / ${file.originalPath}` })));
  const profile = settings?.encryptedStorageReady ? settings.providers.find((provider) => provider.id === settings.defaultProviderId && provider.hasCredential && provider.model) : undefined;
  const proposal = session.aiProposal;
  const busy = activity !== null;
  const locked = disabled || busy;
  useEffect(() => {
    const controller = new AbortController();
    setSettings(null); setSettingsError('');
    request<SiteAiSettings>('/api/admin/ai', { signal: controller.signal })
      .then((next) => { if (!controller.signal.aborted) setSettings(next); })
      .catch((reason: unknown) => { if (!controller.signal.aborted) setSettingsError(reason instanceof Error ? reason.message : 'Could not load AI settings'); });
    return () => controller.abort();
  }, [request, settingsRevision]);
  useEffect(() => {
    onBusyChange?.(busy);
    return () => onBusyChange?.(false);
  }, [busy, onBusyChange]);
  async function generate() {
    if (locked || !profile?.model || !window.confirm('Generate an AI organization proposal?\n\nProject titles (including any English display title), categories, selected folder names, file names, sizes, current destinations and any attached renders will be sent to the configured AI provider. It may suggest an English title for your review. No source files or document contents are sent.\n\nUsage charges may occur. Continue?')) return;
    setActivity('generation'); setError('');
    requestId.current ??= crypto.randomUUID();
    try {
      const next = await request<LegacyImportSession>(`/api/library/imports/${session.id}/ai`, { method: 'POST', body: JSON.stringify({
        expectedRevision: session.revision, requestId: requestId.current, providerId: profile.id,
        images: renders.map(({ fileId, data }) => ({ fileId, data: data.split(',')[1] })),
      }) });
      onSession(next); requestId.current = null;
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'AI request failed. Refresh before retrying.'); } finally { setActivity(null); }
  }
  async function preview() {
    if (!fileId) return;
    setActivity('preview'); setError(''); setGeometry(null);
    try { setGeometry(await request<MeshGeometry>(`/api/library/imports/${session.id}/files/${fileId}/geometry`)); }
    catch (reason) { setError(reason instanceof Error ? reason.message : 'Preview unavailable'); } finally { setActivity(null); }
  }
  return <section className="ai-organization" aria-label="AI organization">
    <div className="library-management-actions">
      {settingsError ? <button className="button button-outline" type="button" disabled={locked} onClick={() => setSettingsRevision((current) => current + 1)}><RefreshCw size={16} /> Retry AI setup</button>
        : settings && !profile ? <Link className="button button-outline" to={settingsPath}><Settings size={16} /> Configure AI</Link>
          : <button className="button button-outline" type="button" disabled={locked || !profile} onClick={() => void generate()}><Sparkles size={16} /> Generate proposal</button>}
      {actions}
    </div>
    {settingsError && <p className="notice notice-error" role="alert">{settingsError}</p>}
    {error && <p className="notice notice-error" role="alert">{error}</p>}
    {busy && <p role="status">{activity === 'generation' ? 'Generating proposal...' : 'Loading preview...'}</p>}
    {proposal?.status === 'pending' && !busy && <p role="status">Proposal request is pending. Refresh to check completion.</p>}
    {proposal?.error && <p className="notice notice-error" role="alert">{proposal.error}</p>}
    <details className="legacy-files"><summary>Preview selected models</summary>
      <div className="library-management-actions"><label>Model file<select aria-label="Preview file" value={fileId} disabled={locked} onChange={(event) => { setFileId(event.target.value); setGeometry(null); }}><option value="">Select a model</option>{files.map((file) => <option value={file.id} key={`${file.projectKey}:${file.id}`}>{file.label}</option>)}</select></label><button className="button button-outline" type="button" disabled={locked || !fileId} onClick={() => void preview()}><Eye size={16} /> Preview</button></div>
      {geometry && <Suspense fallback={<p role="status">Loading viewer...</p>}><InteractiveMesh fileName={files.find((file) => file.id === fileId)?.originalPath ?? 'Model'} geometry={geometry}
        onSnapshot={profile?.allowImages && profile.supportsImages ? (data) => {
          if (data.length > 1_400_000) { setError('This render is too large. Resize the preview and try again.'); return; }
          setRenders((current) => [...current.filter((render) => render.fileId !== fileId), { fileId, data, name: files.find((file) => file.id === fileId)?.label ?? 'Render' }].slice(-3));
        } : undefined} /></Suspense>}
      {renders.length > 0 && <p className="small-note">{renders.length} of 3 renders attached.</p>}
      <div className="ai-renders">{renders.map((render) => <figure key={render.fileId}><img src={render.data} alt={render.name} /><figcaption>{render.name}</figcaption><button className="legacy-icon-button" type="button" title="Remove render" aria-label={`Remove ${render.name}`} disabled={locked} onClick={() => setRenders((current) => current.filter((item) => item.fileId !== render.fileId))}><X size={16} /></button></figure>)}</div>
    </details>
  </section>;
}