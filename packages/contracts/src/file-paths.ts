import type { LegacyPartMatch } from './library-publication.js';

const natural = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

export function comparePaths(a: string, b: string): number {
  return natural.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0);
}

const files = new Set([
  '.ds_store', 'thumbs.db', 'ehthumbs.db', 'ehthumbs_vista.db', 'desktop.ini',
  '.directory', '.apdisk', '.lsoverride', '.volumeicon.icns',
]);
const directories = new Set([
  '__macosx', '.appledouble', '.spotlight-v100', '.trashes', '.fseventsd',
  '.temporaryitems', '$recycle.bin', 'system volume information',
]);

export function isOsMetadata(path: string): boolean {
  const parts = path.toLowerCase().split('/');
  const name = parts.at(-1)!;
  return files.has(name) || name.startsWith('._') ||
    parts.some((part) => directories.has(part) || /^\.trash(?:-\d+)?$/.test(part));
}

export function isExplicitBackup(path: string): boolean {
  const name = path.split('/').at(-1)!;
  return /\.(bak|backup)$/i.test(name) || name.endsWith('~') ||
    /(?:^|[^a-z0-9])back[-_ ]?ups?(?=$|[^a-z0-9])/i.test(name) ||
    path.split('/').slice(0, -1).some((part) => /^back[-_ ]?ups?$/i.test(part));
}

export function isArchiveOrBackup(path: string): boolean {
  return /\.zip$/i.test(path) || isExplicitBackup(path);
}

export function linkedLayout(paths: string[]) {
  const active = paths.filter((path) => !isOsMetadata(path) && !isArchiveOrBackup(path));
  const model = active.some((path) => /\.(scad|obj|gltf|sldasm|sldprt|iam|ipt|fcstd|catproduct|catpart)$/i.test(path));
  const html = active.some((path) => /\.html?$/i.test(path));
  return { folder: model ? 'models' : html ? 'docs' : null, model, html };
}

const neutralDirectories = /^(files?|models?|meshes|sources?|stls?|steps?|parts?)$/i;
const key = (name: string) => name.normalize('NFC').toLowerCase();

// Only decode a whole stem that looks like a form-encoded phrase. A single
// plus, material suffix, sum, or signed measurement is not evidence of encoding.
export function decodeWordSeparators(stem: string): string {
  if (!stem.includes('+')) return stem;
  const words = stem.split('+');
  if (words.length < 3 || words.filter(word => /\p{L}{2}/u.test(word)).length < 2) return stem;
  for (const [index, word] of words.entries()) {
    if (word === '-' && index > 0 && index < words.length - 1) continue;
    if (/^\d+$/.test(word) && (index === 0 || words[index - 1] === '-')) continue;
    if (!/^(?:\p{L}[\p{L}\p{M}\p{N}]*|v\d+(?:\.\d+)+)$/iu.test(word)) return stem;
    if (index < words.length - 1 && (/(?:PLA|PETG|ABS|ASA|TPU|PA|(?:^|\d)B)$/i.test(word) || /^\p{L}$/u.test(word))) return stem;
  }
  return words.join(' ');
}

export function matchParts(paths: string[], linked: boolean): LegacyPartMatch[] {
  const groups = new Map<string, { path: string; step: boolean; label: string }[]>();
  for (const path of paths) {
    if (isOsMetadata(path) || isArchiveOrBackup(path)) continue;
    const directories = path.split('/');
    const match = /^(.+)\.(step|stp|stl)$/i.exec(directories.pop()!);
    if (!match) continue;
    // Only treat a hyphen between letters as a separator (Body-v2), never a numeric sign.
    const label = decodeWordSeparators(match[1]).replace(/(?<=\p{L})-(?=\p{L})/gu, ' ').replace(/[\s_]+/g, ' ').trim();
    if (!label) continue;
    const variant = directories.filter((part) => !neutralDirectories.test(part)).map(key);
    const groupKey = JSON.stringify([variant, key(label)]);
    const group = groups.get(groupKey) ?? [];
    group.push({ path, step: match[2].toLowerCase() !== 'stl', label });
    groups.set(groupKey, group);
  }
  const matches: LegacyPartMatch[] = [];
  for (const group of groups.values()) {
    const source = group.find((item) => item.step);
    if (!source || !group.some((item) => !item.step)) continue;
    matches.push({
      label: source.label, paths: group.map((item) => item.path),
      status: !linked && group.length === 2 ? 'paired' : 'review',
    });
  }
  return matches;
}

export function orderedFiles<T>(files: T[], pathOf: (file: T) => string): T[] {
  const ordered = [...files].sort((a, b) => comparePaths(pathOf(a), pathOf(b)));
  const paths = ordered.map(pathOf);
  if (linkedLayout(paths).folder) return ordered;
  // Anchor both formats at their first natural path. Ambiguous groups keep raw path order.
  const anchors = new Map<string, string>();
  for (const match of matchParts(paths, false)) {
    if (match.status === 'paired') anchors.set(match.paths[1], match.paths[0]);
  }
  if (!anchors.size) return ordered;
  const anchor = (file: T) => anchors.get(pathOf(file)) ?? pathOf(file);
  return ordered.sort((a, b) => comparePaths(anchor(a), anchor(b)));
}
