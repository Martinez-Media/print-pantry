import { randomUUID } from 'node:crypto';
import { extname } from 'node:path';
import { decodeWordSeparators, isArchiveOrBackup, linkedLayout, type ReviewFinding } from '@print-pantry/contracts';
import { openManagedFile } from './files.js';
import { binaryStlEvidence } from './mesh-preview.js';

export type ReviewFile = {
  id: string; version: string; name: string; label: string | null; path: string; kind: string;
  relative_path: string; size_bytes: string; mtime_ms: string; content_hash: string;
};
export type ReviewProject = {
  id: string; name: string; title: string | null; category: string | null; files: ReviewFile[];
};
export type Comparison = { files: string[]; observation: string };

export function reviewFiles(project: ReviewProject) {
  return project.files.filter(f => !isArchiveOrBackup(f.path) && !f.path.startsWith('zip/backup/'));
}

export function locked(project: ReviewProject) {
  return !!linkedLayout(project.files.map(f => f.path)).folder;
}

export function finding(project: ReviewProject, file: ReviewFile | undefined, kind: ReviewFinding['kind'],
  after: string | null, reason: string, evidence: string[], source: ReviewFinding['source']): ReviewFinding {
  return { id: randomUUID(), projectId: project.id, fileId: file?.id ?? null, kind, source,
    before: file ? file.label ?? file.name : project.title ?? project.name, after, reason, evidence, state: 'open' };
}

function clean(name: string) {
  return decodeWordSeparators(name.normalize('NFC')).replace(/\s+/g, ' ').trim();
}

export function labelConflict(project: ReviewProject, file: ReviewFile, name: string) {
  const key = (value: string) => value.normalize('NFC').toLowerCase();
  return project.files.some(other => file.id !== other.id &&
    [other.label, other.name].some(value => value && key(value) === key(name)));
}

export async function reviewEvidence(projects: ReviewProject[], root?: string) {
  const findings: ReviewFinding[] = [];
  const comparisons: Comparison[] = [];
  const files = projects.flatMap(project => reviewFiles(project).map(file => ({ project, file })));
  const records = new Map<string, NonNullable<Awaited<ReturnType<typeof binaryStlEvidence>>>>();
  let budget = 128 * 1024 * 1024;
  let skipped = 0;
  for (const p of projects) {
    const title = clean(p.name);
    if (!p.title && title && title !== p.name && title.length <= 256) {
      findings.push(finding(p, undefined, 'title', title, 'Normalize encoded separators or extra spaces.', [p.name], 'local'));
    }
  }
  for (const { project, file } of files) {
    const ext = extname(file.name);
    const name = clean(file.name.slice(0, file.name.length - ext.length)) + ext;
    if (!locked(project) && !file.label && name !== file.name && name.length <= 256 && name !== ext &&
      !labelConflict(project, file, name)) {
      findings.push(finding(project, file, 'file', name, 'Clean up spacing in the file label.', [file.path], 'local'));
    }
    if (ext.toLowerCase() !== '.stl') continue;
    const size = Number(file.size_bytes);
    if (size > budget || size > 32 * 1024 * 1024 || !root) { skipped++; continue; }
    budget -= size;
    const handle = await openManagedFile(root, file);
    try {
      const mesh = await binaryStlEvidence(handle, size);
      if (mesh) records.set(file.id, mesh);
      else skipped++;
    } finally { await handle.close(); }
  }
  // Group matches instead of generating every pair in a duplicate-heavy selection.
  function groupMatches(key: (file: ReviewFile) => string | undefined, description: string, different: (file: ReviewFile) => string) {
    const groups = new Map<string, typeof files>();
    for (const entry of files) {
      const value = key(entry.file);
      if (!value) continue;
      const group = groups.get(value) ?? [];
      group.push(entry);
      groups.set(value, group);
    }
    for (const group of groups.values()) {
      if (group.length < 2 || new Set(group.map(e => different(e.file))).size < 2) continue;
      const { project, file } = group[0];
      comparisons.push({ files: group.map(e => e.file.id), observation: description });
      findings.push(finding(project, file, 'inspect', null, description,
        group.map(e => `#${e.project.id} · ${e.file.path}`), 'local'));
    }
  }
  const model = (f: ReviewFile) => ['mesh', 'source', 'print'].includes(f.kind);
  groupMatches(f => model(f) ? f.content_hash : undefined,
    'Identical file hashes. Compare the projects and print profiles before choosing a copy.', f => f.id);
  groupMatches(f => records.get(f.id)?.digest,
    'Identical binary STL triangle records, different headers. Other files and print profiles may differ.', f => f.content_hash);
  groupMatches(f => records.get(f.id)?.spans.join(','),
    'Same STL bounding-box spans, different triangle records. Check the intended scale and variant; STL has no units.',
    f => records.get(f.id)!.digest);
  return { findings, comparisons, compared: records.size, skipped };
}
