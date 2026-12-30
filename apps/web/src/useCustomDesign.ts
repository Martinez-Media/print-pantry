import { useEffect, useRef, useState } from 'react';
import type { ScadCatalog, ScadPreview } from '@print-pantry/contracts';
import { apiRequest, errorMessage } from './api.js';
import { generatedFile, initialDesign, type DesignDraft } from './ScadCustomizer.js';

export function useCustomDesign(path: string, catalog: ScadCatalog | undefined, mode: string, sourceAccess: boolean, requesting: boolean) {
  const [drafts, setDrafts] = useState<Record<string, DesignDraft>>({});
  const [generating, setGenerating] = useState(false);
  const visual = useRef<HTMLDivElement>(null);
  const focusPreview = useRef<string | undefined>(undefined);
  const generator = catalog?.generators.find(g => g.enabled && mode === `custom:${g.id}`);
  const key = `${path}:${catalog?.revision}:${mode}`;
  const draft = drafts[key] ?? initialDesign(generator);
  const preview = generator && draft.preview && generatedFile(generator.name, draft.preview.id, sourceAccess);

  function showPreview() {
    visual.current?.focus({ preventScroll: true });
    visual.current?.scrollIntoView({ block: 'nearest' });
  }
  useEffect(() => {
    if (!generating && focusPreview.current) {
      if (requesting && focusPreview.current === key) showPreview();
      focusPreview.current = undefined;
    }
  }, [generating, requesting, key]);

  function updateDraft(next: DesignDraft) {
    setDrafts(previous => ({ ...previous, [key]: next }));
  }

  async function generate() {
    if (!generator || !catalog || generating) return;
    setGenerating(true);
    try {
      const result = await apiRequest<ScadPreview>(`${path}/preview`, { method: 'POST',
        body: JSON.stringify({ generatorId: generator.id, revision: catalog.revision, values: draft.values }) });
      focusPreview.current = key;
      updateDraft({ ...draft, preview: result, dirty: false, error: undefined });
      return result.id;
    } catch (reason) {
      updateDraft({ ...draft, dirty: true, error: errorMessage(reason) });
    } finally { setGenerating(false); }
  }

  return { generator, draft, preview, generating, generate, visual, showPreview, updateDraft,
    reset: () => setDrafts({}), invalidate: () => updateDraft({ ...draft, dirty: true }) };
}
