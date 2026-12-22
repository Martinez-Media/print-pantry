import { useEffect, useLayoutEffect, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { Eye, RefreshCw, Settings, Sparkles, X } from 'lucide-react';
import type { LegacyImportSession, SiteAiSettings } from '@print-pantry/contracts';
import { InteractivePreview } from './ProjectPreview.js';
import { useImportOperation } from './useImportOperation.js';
import { useSubmissionKey } from './useSubmissionKey.js';

type Request = <Result>(path: string, init?: RequestInit) => Promise<Result>;
type Render = { fileId: string; data: string; name: string };

type OrganizationProps = {
  session: LegacyImportSession; request: Request; disabled: boolean; onSession: (next: LegacyImportSession) => void;
  onBusyChange?: (busy: boolean) => void; actions?: ReactNode;
};

export function AiOrganization(props: OrganizationProps) {
  return <ProposalWorkspace key={props.session.id} {...props} />;
}

function ProposalWorkspace({ session, request, disabled, onSession, onBusyChange, actions }: OrganizationProps) {
  const [settings, setSettings] = useState<SiteAiSettings | null>(null);
  const [settingsError, setSettingsError] = useState('');
  const [settingsRevision, setSettingsRevision] = useState(0);
  const { busy, run } = useImportOperation(session.revision, request);
  const [error, setError] = useState('');
  const [fileId, setFileId] = useState('');
  const [previewOpen, setPreviewOpen] = useState(false);
  const [renders, setRenders] = useState<Render[]>([]);
  const generation = useSubmissionKey();
  const settingsPath = `/settings/ai?returnTo=${encodeURIComponent(`/import-library?session=${session.id}`)}`;
  const files = session.projects.flatMap((project) => project.files.filter((file) => /\.(stl|3mf)$/i.test(file.originalPath)).map((file) => ({ ...file, projectKey: project.key, label: `${project.name} / ${file.originalPath}` })));
  const profile = settings?.encryptedStorageReady ? settings.providers.find((provider) => provider.id === settings.defaultProviderId && provider.hasCredential && provider.model) : undefined;
  const proposal = session.aiProposal;
  const locked = disabled || busy;
  useEffect(() => {
    const controller = new AbortController();
    setSettings(null); setSettingsError('');
    request<SiteAiSettings>('/api/admin/ai', { signal: controller.signal })
      .then((next) => { if (!controller.signal.aborted) setSettings(next); })
      .catch((reason: unknown) => { if (!controller.signal.aborted) setSettingsError(reason instanceof Error ? reason.message : 'Could not load AI settings'); });
    return () => controller.abort();
  }, [request, settingsRevision]);
  useLayoutEffect(() => {
    onBusyChange?.(busy);
    return () => onBusyChange?.(false);
  }, [busy, onBusyChange]);
  useLayoutEffect(() => { setError(''); }, [session.revision]);
  function generate() {
    if (locked || !profile?.model || !window.confirm('Generate an AI organization proposal?\n\nProject titles (including any English display title), categories, selected folder names, file names, sizes, current destinations and any attached renders will be sent to the configured AI provider. It may suggest an English title for your review. No source files or document contents are sent.\n\nUsage charges may occur. Continue?')) return;
    setError('');
    const payload = {
      expectedRevision: session.revision, providerId: profile.id,
      images: renders.map(({ fileId, data }) => ({ fileId, data: data.split(',')[1] })),
    };
    void run((signal) => request<LegacyImportSession>(`/api/library/imports/${session.id}/ai`, {
      signal, method: 'POST', body: JSON.stringify({ ...payload, requestId: generation.keyFor(payload) }),
    }), (next) => {
      if (next.id !== session.id || next.revision < session.revision) return;
      generation.clear();
      onSession(next);
    }, (reason) => setError(reason instanceof Error ? reason.message : 'AI request failed. Refresh before retrying.'));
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
    {busy && <p role="status">Generating proposal...</p>}
    {proposal?.status === 'pending' && !busy && <p role="status">Proposal request is pending. Refresh to check completion.</p>}
    {proposal?.error && <p className="notice notice-error" role="alert">{proposal.error}</p>}
    <details className="legacy-files"><summary>Preview selected models</summary>
      <div className="library-management-actions"><label>Model file<select aria-label="Preview file" value={fileId} disabled={locked} onChange={(event) => { setFileId(event.target.value); setPreviewOpen(false); }}><option value="">Select a model</option>{files.map((file) => <option value={file.id} key={`${file.projectKey}:${file.id}`}>{file.label}</option>)}</select></label><button className="button button-outline" type="button" disabled={locked || !fileId} onClick={() => setPreviewOpen(!previewOpen)}><Eye size={16} /> {previewOpen ? 'Close preview' : 'Preview'}</button></div>
      {previewOpen && fileId && <InteractivePreview key={`${session.id}:${fileId}`} name={files.find(file => file.id === fileId)?.originalPath ?? 'Model'}
        url={`/api/library/imports/${session.id}/files/${fileId}/geometry`}
        onSnapshot={!locked && profile?.allowImages && profile.supportsImages ? (data) => {
          if (data.length > 1_400_000) { setError('This render is too large. Resize the preview and try again.'); return; }
          setRenders((current) => [...current.filter((render) => render.fileId !== fileId), { fileId, data, name: files.find((file) => file.id === fileId)?.label ?? 'Render' }].slice(-3));
        } : undefined} />}
      {renders.length > 0 && <p className="small-note">{renders.length} of 3 renders attached.</p>}
      <div className="ai-renders">{renders.map((render) => <figure key={render.fileId}><img src={render.data} alt={render.name} /><figcaption>{render.name}</figcaption><button className="legacy-icon-button" type="button" title="Remove render" aria-label={`Remove ${render.name}`} disabled={locked} onClick={() => setRenders((current) => current.filter((item) => item.fileId !== render.fileId))}><X size={16} /></button></figure>)}</div>
    </details>
  </section>;
}