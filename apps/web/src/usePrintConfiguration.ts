import { useCallback, useState } from 'react';
import { detailNames, maxModelColors, type CatalogFile, type CatalogProjectDetail, type ModelColor,
  type ModelColorChoice, type PrintOption, type PrintRequestSelection, type ScadCatalog } from '@print-pantry/contracts';
import { useResource } from './api.js';
import type { ColorEdit, ModelPaletteState } from './ModelPalette.js';
import { chosenSwatch, defaultIntent, preferenceName, usePrintSettings } from './PrintChoices.js';
import { modelGroups, modelName, primaryModel } from './print-models.js';
import { useCustomDesign } from './useCustomDesign.js';

export const requestableFileTypes = new Set(['mesh', 'source', 'print']);

export function usePrintConfiguration(project: CatalogProjectDetail, sourceAccess: boolean, fileRevision: number, requesting: boolean) {
  const printFiles = project.files.filter(file => requestableFileTypes.has(file.fileType.toLowerCase()));
  const selectableFiles = printFiles.filter(file => file.available && file.versionId);
  const [versions, setVersions] = useState(new Map<string, string>());
  const [choice, setChoice] = useState<string | null>(null);
  const [intent, setIntent] = useState(defaultIntent);
  const [colorEdits, setColorEdits] = useState<ColorEdit[]>([]);
  const [palettes, setPalettes] = useState(new Map<string, ModelColor[] | null>());
  const rememberPalette = useCallback((version: string, colors: ModelColor[] | null) => {
    setPalettes(previous => new Map(previous).set(version, colors));
  }, []);
  const base = `/api/projects/${encodeURIComponent(project.id)}`;
  const options = useResource<{ revision: number; items: PrintOption[] }>(`${base}/print-options`, fileRevision);
  const settings = usePrintSettings();
  const customPath = `${base}/customizers`;
  const hasDesigns = selectableFiles.some(f => f.extension.toLowerCase() === '.scad');
  const custom = useResource<ScadCatalog>(hasDesigns ? customPath : null, fileRevision);
  // Keep only the editor mounted through refresh. Requests must use the current approval.
  const [lastCatalog, setLastCatalog] = useState<ScadCatalog>();
  if (custom.data && custom.data !== lastCatalog) setLastCatalog(custom.data);
  const generators = custom.data?.generators.filter(g => g.enabled) ?? [];
  const groups = modelGroups(selectableFiles);
  const primary = primaryModel(groups);
  const mode = choice ?? options.data?.items.find(o => o.isDefault && o.available)?.id ??
    (options.data && generators.length === 1 && !groups.length ? `custom:${generators[0].id}`
      : options.data && primary ? `model:${primary.versionId}` : 'operator');
  const design = useCustomDesign(customPath, custom.data, mode, sourceAccess, requesting);
  const { generator, draft, preview } = design;
  const model = selectableFiles.find(file => file.printVersion && `model:${file.printVersion}` === mode);
  const option = options.data?.items.find(o => o.id === mode && o.available);
  const needsChoice = mode === 'files' ? !sourceAccess || !selectableFiles.length : mode !== 'operator' && !option && !model && !generator;
  const waiting = choice === null && ((!options.data && !options.error) || (hasDesigns && !custom.data && !custom.error));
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
  const change: ModelPaletteState['change'] = (version, slot, edit) => {
    setColorEdits(previous => {
      const other = previous.filter(item => item.choice.versionId !== version || (slot !== undefined && item.choice.slot !== slot));
      return edit ? [...other, edit] : other;
    });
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
  const blocked = design.generating || (!!generator && (!preview || !!draft.dirty || !palettes.get(preview.id))) ||
    needsChoice || waiting || !project.available || changedFiles || changedSwatch || outdatedOption ||
    invalidColors || modelColors.length > maxModelColors || (configured && models.some(f => !palettes.has(f.printVersion!))) ||
    (mode === 'files' && !selected.length);

  function selectFile(file: CatalogFile, checked: boolean) {
    setVersions(current => {
      const next = new Map(current);
      if (checked && file.versionId) next.set(file.id, file.versionId);
      else next.delete(file.id);
      return next;
    });
  }

  async function generate() {
    setChoice(mode);
    const id = await design.generate();
    if (id && preview && id !== preview.id) {
      setColorEdits(previous => previous.filter(e => e.choice.versionId !== id).map(e =>
        e.choice.versionId !== preview.id ? e : { ...e, choice: { ...e.choice, assetId: id, versionId: id } }));
    }
  }

  function reset() {
    setVersions(new Map());
    setChoice(null);
    setIntent(defaultIntent);
    setColorEdits([]);
    design.reset();
  }

  function invalidate(filesChanged: boolean) {
    if (generator) {
      design.invalidate();
      custom.reload();
    }
    if (option || (model && filesChanged)) setChoice('');
    options.reload();
    settings.reload();
  }

  const target = preview ? { previewId: preview.id } : option ? { optionId: option.id, optionVersion: option.version }
    : model ? { model: { id: model.id, printVersion: model.printVersion! } } : { selected };
  return {
    printFiles, selectableFiles, versions, selectFile, changedFiles,
    removeChangedFiles: () => setVersions(new Map(selected.map(f => [f.assetId, f.versionId]))),
    options, settings, custom, customPath, editorCurrent: !hasDesigns || !!custom.data,
    editorCatalog: hasDesigns ? custom.data ?? lastCatalog : lastCatalog && { revision: '', generators: [] },
    generators, design, generate, mode, setChoice, groups, model, option, models,
    needsChoice, waiting, configured, intent, setIntent, requestedColors, colorSummary, invalidColors, outdatedOption,
    palette: { edits: colorEdits, swatches: settings.data?.swatches ?? [], defaultHex: swatch?.hex, change }, rememberPalette,
    modelColors, summary, next, blocked, reset, invalidate,
    body: { ...intent, preference, projectId: project.id },
    selection: mode === 'operator' ? null : { ...target, ...(modelColors.length && { modelColors }) },
  };
}
