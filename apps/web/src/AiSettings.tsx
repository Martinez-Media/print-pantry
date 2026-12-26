import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { ArrowLeft, Plus, RefreshCw, Save, Trash2 } from 'lucide-react';
import type { AiProviderProfile, AiProviderUpdate, SiteAiSettings } from '@print-pantry/contracts';
import { ApiError } from './api.js';

type Request = <Result>(path: string, init?: RequestInit) => Promise<Result>;
const names = { openai: 'OpenAI', copilot: 'GitHub Copilot SDK' };
const defaults: AiProviderUpdate = { kind: 'openai', name: names.openai, model: null, allowImages: false, supportsImages: false, maxInputChars: 40000, maxOutputTokens: 8000 };

function ProviderForm({ profile, busy, save, refresh, remove, isDefault, cancel }: { profile?: AiProviderProfile; busy: boolean;
  save: (id: string, value: AiProviderUpdate, makeDefault: boolean) => Promise<void>; refresh: (id: string) => void;
  remove: (id: string) => void; isDefault?: boolean; cancel?: () => void }) {
  const [id] = useState(() => profile?.id ?? crypto.randomUUID());
  const [value, setValue] = useState<AiProviderUpdate>(() => profile ? { kind: profile.kind, name: profile.name, model: profile.model,
    allowImages: profile.allowImages, supportsImages: profile.supportsImages, maxInputChars: profile.maxInputChars, maxOutputTokens: profile.maxOutputTokens } : { ...defaults });
  const [credential, setCredential] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const selected = profile?.models.find((model) => model.id === value.model);
  const connecting = !profile || Boolean(credential);
  const canMakeDefault = !isDefault && !connecting && !!selected;
  return <form className="legacy-project ai-provider" onSubmit={(event) => {
    event.preventDefault();
    const submitter = (event.nativeEvent as SubmitEvent).submitter;
    void save(id, { ...value, ...(credential ? { credential, model: null, allowImages: false, supportsImages: false } : {}) },
      canMakeDefault && submitter?.getAttribute('value') === 'default');
  }}>
    <h3>{profile?.name ?? 'Connect a provider'}{isDefault && ' · Default'}</h3>
    <div className="legacy-metadata">
      <label>Provider<select value={value.kind} disabled={busy || Boolean(profile)} onChange={(event) => {
        const kind = event.target.value as AiProviderUpdate['kind'];
        setCredential('');
        setValue({ ...value, kind, name: value.name === names[value.kind] ? names[kind] : value.name });
      }}><option value="openai">OpenAI</option><option value="copilot">GitHub Copilot SDK</option></select></label>
      <label>Name<input required maxLength={100} value={value.name} disabled={busy} onChange={(event) => setValue({ ...value, name: event.target.value })} /></label>
      <label>{value.kind === 'openai' ? 'OpenAI API key' : 'GitHub token with Copilot access'}<input type="password" autoComplete="new-password" required={!profile?.hasCredential} maxLength={4096} pattern="\S+" title="Enter the credential without spaces." value={credential} disabled={busy} placeholder={profile?.hasCredential ? 'Stored securely; leave blank to keep' : ''} onChange={(event) => setCredential(event.target.value)} /></label>
      {profile && <label>Model<select value={value.model ?? ''} disabled={busy || connecting || !profile.models.length} onChange={(event) => {
        const model = profile.models.find((item) => item.id === event.target.value);
        setValue({ ...value, model: model?.id ?? null, supportsImages: model?.vision ?? false, allowImages: false });
      }}><option value="">Select an account model</option>{profile.models.map((model) => <option value={model.id} key={model.id}>{model.name}</option>)}</select></label>}
    </div>
    {value.kind === 'copilot' && <p className="small-note quiet">Requires a separately authorized GitHub token and Copilot entitlement. The editor login is not used.</p>}
    {connecting ? <p className="small-note">Connecting saves the credential and requests the list of models from {names[value.kind]}.
      {profile && ' Replacing the credential clears the selected model, image permission and any default for this provider.'}</p> :
      !profile.models.length && !busy && <p role="status">No models available. Check your credential and model access, then refresh account models.</p>}
    {!connecting && value.model && <>
      {selected?.vision === null && <label className="ai-check"><input type="checkbox" checked={value.supportsImages} disabled={busy} onChange={(event) => setValue({ ...value, supportsImages: event.target.checked, allowImages: false })} /> This model accepts images (confirm with provider)</label>}
      <label className="ai-check"><input type="checkbox" checked={value.allowImages} disabled={busy || !value.supportsImages} onChange={(event) => setValue({ ...value, allowImages: event.target.checked })} /> Allow optional render sharing</label>
    </>}
    <details className="ai-limits"><summary>Advanced limits</summary>
      <p className="small-note">These limits apply per request. They don’t cap spending.</p>
      <div className="legacy-metadata">
        <label>Maximum input characters<input type="number" required min={2000} max={100000} step={1000} value={value.maxInputChars} disabled={busy} onChange={(event) => setValue({ ...value, maxInputChars: Number(event.target.value) })} /></label>
        <label>Maximum output tokens<input type="number" required min={1000} max={20000} step={1000} value={value.maxOutputTokens} disabled={busy} onChange={(event) => setValue({ ...value, maxOutputTokens: Number(event.target.value) })} /></label>
      </div>
    </details>
    <div className="library-management-actions">
      <button className={`button ${canMakeDefault ? 'button-outline' : 'button-primary'}`} type="submit" disabled={busy}>
        <Save size={16} /> {connecting ? 'Connect and load models' : 'Save provider'}</button>
      {canMakeDefault && <button className="button button-primary" type="submit" value="default" disabled={busy}>Save as default</button>}
      {profile && <button className="button button-quiet" type="button" disabled={busy || connecting} onClick={() => refresh(id)}><RefreshCw size={16} /> Refresh account models</button>}
      {cancel && <button className="button button-quiet" type="button" disabled={busy} onClick={cancel}>Cancel</button>}
      {profile && <button className="legacy-icon-button" type="button" title="Delete provider" aria-label={`Delete ${profile.name}`} disabled={busy} onClick={() => setConfirmDelete(true)}><Trash2 size={18} /></button>}
    </div>
    {confirmDelete && <div role="alertdialog" aria-label="Delete provider"><p>Delete {profile?.name} and its saved credential?</p><button type="button" className="button button-outline" disabled={busy} onClick={() => remove(id)}>Delete provider</button><button type="button" className="button button-quiet" onClick={() => setConfirmDelete(false)}>Cancel</button></div>}
  </form>;
}

export function AiSettings({ request }: { request: Request }) {
  const [params] = useSearchParams();
  const returnValue = params.get('returnTo');
  const returnTo = returnValue && /^\/(?:import-library|library-review)(?:\?|$)/.test(returnValue) ? returnValue : null;
  const [settings, setSettings] = useState<SiteAiSettings | null>(null);
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [reload, setReload] = useState(0);
  const active = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => active.current?.abort(), [request]);
  useEffect(() => {
    const controller = new AbortController();
    request<SiteAiSettings>('/api/admin/ai', { signal: controller.signal }).then((next) => { if (!controller.signal.aborted) { setSettings(next); setError(''); } })
      .catch((reason: unknown) => { if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : 'Could not load AI settings'); });
    return () => controller.abort();
  }, [request, reload]);
  async function command(path: string, method: string, body: object = {}, followUp?: { path: string; method: string; body?: object }) {
    if (!settings || busy) return;
    setBusy(true); setError(''); setMessage('');
    const controller = new AbortController();
    active.current = controller;
    const { signal } = controller;
    const update = (path: string, method: string, revision: number, body: object = {}) =>
      request<SiteAiSettings>(`/api/admin/ai/${path}`, { signal, method, body: JSON.stringify({ ...body, expectedRevision: revision }) });
    let saved = false;
    try {
      const next = await update(path, method, settings.revision, body);
      if (signal.aborted) return;
      setSettings(next); setAdding(false);
      saved = true;
      const result = followUp ? await update(followUp.path, followUp.method, next.revision, followUp.body) : next;
      if (signal.aborted) return;
      if (followUp) setSettings(result);
      setMessage(followUp?.path === 'default' ? 'Default provider and model saved.' :
        followUp && result.providers.find(p => `providers/${p.id}` === path)?.models.length ?
          'Provider saved. Choose an available model.' : 'AI settings updated.');
    } catch (reason) {
      if (signal.aborted) return;
      const recovery = !saved ? '' : followUp?.path === 'default' ?
        'Model saved. Reload settings to check the default provider. ' :
        'Credential saved. Refresh account models to retry the connection. ';
      if (reason instanceof ApiError && (reason.status === 401 || reason.code === 'reauthenticate')) {
        setError(`${recovery}Review the provider and save again after signing in.`);
      } else setError(recovery + (reason instanceof Error ? reason.message : 'Could not update AI settings'));
    } finally { setBusy(false); }
  }
  function save(id: string, value: AiProviderUpdate, makeDefault: boolean) {
    return command(`providers/${id}`, 'PUT', value, value.credential ? { path: `providers/${id}/models`, method: 'POST' } :
      makeDefault ? { path: 'default', method: 'PUT', body: { providerId: id } } : undefined);
  }
  return <section className="legacy-import ai-settings" aria-labelledby="ai-settings-title">
    {returnTo && <Link className="back-link" to={returnTo}><ArrowLeft size={16} /> {returnTo.startsWith('/library-review') ? 'Return to Review names' : 'Return to import'}</Link>}
    <header className="legacy-heading"><h2 className="sr-only" id="ai-settings-title">AI settings</h2><button type="button" className="legacy-icon-button" title="Reload AI settings" aria-label="Reload AI settings" disabled={busy} onClick={() => { setMessage(''); setReload((value) => value + 1); }}><RefreshCw size={18} /></button></header>
    <p>Choose the default model for imports and name suggestions. Nothing from the library is shared until you confirm. Shared inventories and images may incur provider charges.</p>
    {error && <p className="notice notice-error" role="alert">{error}</p>}
    {(busy || message) && <p role="status">{busy ? 'Updating AI settings…' : message}</p>}
    {!settings ? !error && <p role="status">Loading AI settings...</p> : <>
      {!settings.encryptedStorageReady && <p className="notice notice-error" role="alert">Ask your server administrator to enable encrypted credential storage before connecting a provider.</p>}
      {settings.providers.some(provider => provider.model) && <label>Default provider<select aria-label="Default provider" disabled={busy} value={settings.defaultProviderId ?? ''} onChange={(event) => void command('default', 'PUT', { providerId: event.target.value || null })}>
        <option value="">No default selected</option>{settings.providers.filter((provider) => provider.model).map((provider) => <option key={provider.id} value={provider.id}>{provider.name} / {provider.model}</option>)}
      </select></label>}
      {settings.providers.map((profile) => <ProviderForm key={`${profile.id}:${settings.revision}`} profile={profile} busy={busy || !settings.encryptedStorageReady}
        save={save} isDefault={profile.id === settings.defaultProviderId} refresh={(id) => void command(`providers/${id}/models`, 'POST')} remove={(id) => void command(`providers/${id}`, 'DELETE')} />)}
      {adding || (!settings.providers.length && settings.encryptedStorageReady) ?
        <ProviderForm busy={busy || !settings.encryptedStorageReady} save={save} cancel={adding ? () => setAdding(false) : undefined} refresh={() => undefined} remove={() => undefined} /> :
        <button type="button" className="button button-outline" disabled={busy || !settings.encryptedStorageReady || settings.providers.length >= 8} onClick={() => setAdding(true)}><Plus size={16} /> Add provider</button>}
    </>}
  </section>;
}