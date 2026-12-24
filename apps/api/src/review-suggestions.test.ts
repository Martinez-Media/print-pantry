import { expect, it } from 'vitest';
import { reviewInput, reviewSuggestions } from './review-suggestions.js';
import { type ReviewProject } from './review-evidence.js';

const project: ReviewProject = {
  id: '17', name: 'Cable Guide', title: null, category: 'Workshop',
  files: ['Cable Giude.stl', 'Desk Cable Guide.step', 'private_backup.zip', 'Desk Cable Guide.3mf'].map((name, i) => ({
    id: `asset-${i}`, name, path: `models/${name}`, kind: 'mesh', version: `v-${i}`, label: null,
    relative_path: `private/project/${name}`, mtime_ms: '0', size_bytes: '50', content_hash: 'sensitive-digest',
  })),
};
const file = { project: 'p1', file: 'p1f1', action: 'file', suggestion: 'Cable Guide.stl',
  reason: 'The title and STEP use Guide.', evidence: ['p1f1', 'p1f2'] };
const title = { ...file, file: null, action: 'title', suggestion: 'Desk Cable Guide', evidence: ['p1f2', 'p1f3'] };
const propose = (changes: unknown[], p = project) => reviewSuggestions(JSON.stringify({ findings: changes }), [p], []);

it('sends only selected labels and local comparison facts, not paths, archives or file hashes', () => {
  const comparisons = [{ files: ['asset-0', 'asset-1'], observation: 'Different triangle records' }];
  const { prompt, images } = reviewInput([project], comparisons, []);
  expect(JSON.parse(prompt)).toMatchObject({ comparisons: [{ files: ['p1f1', 'p1f2'] }],
    projects: [{ key: 'p1', files: [{ name: 'Cable Giude.stl' }, { name: 'Desk Cable Guide.step' }, { name: 'Desk Cable Guide.3mf' }] }] });
  expect(prompt).not.toMatch(/private|backup|sensitive-digest|models\/|asset-|"17"/);
  expect(images).toEqual([]);
});

it('keeps supported changes and turns unverified advice into manual review', () => {
  expect(propose([file, title])).toMatchObject([
    { kind: 'file', before: 'Cable Giude.stl', after: 'Cable Guide.stl' },
    { kind: 'title', before: 'Cable Guide', after: 'Desk Cable Guide' },
  ]);
  for (const change of [{ ...title, suggestion: 'Outdoor Cable Guide' }, { ...title, evidence: ['p1f1', 'p1f1'] },
    { ...file, suggestion: 'Cable Left.stl' }, { ...file, suggestion: '../Cable Guide.stl' },
    { ...file, suggestion: 'Cable Guide.step' }, { ...file, evidence: ['p1f1'] }]) {
    expect(propose([change])).toMatchObject([{ kind: 'inspect', after: null }]);
  }
  expect(propose([file], { ...project, files: [...project.files, { ...project.files[0], id: 'obj', path: 'models/part.obj' }] }))
    .toMatchObject([{ kind: 'inspect', after: null }]);
  expect(() => propose([{ ...file, file: 'p1f4' }])).toThrow('Invalid library review');
  expect(() => propose([{ ...file, project: '18' }])).toThrow('Invalid library review');
  const sizes = { ...project, files: project.files.slice(0, 2).map((f, i) => ({ ...f, name: `Guide ${i + 1}0mm.stl` })) };
  expect(propose([{ ...title, evidence: file.evidence, suggestion: 'Guide -10mm' }], sizes)).toMatchObject([{ kind: 'inspect', after: null }]);
});

it('preserves signed translations and does not replace existing reviewed titles', () => {
  const p = { ...project, name: 'Halter PLA+ M3 +2.5mm' };
  const translation = { ...title, action: 'english', suggestion: 'Holder PLA+ M3 +2.5mm', evidence: [] };
  expect(propose([translation], p)).toMatchObject([{ kind: 'english', after: translation.suggestion }]);
  expect(propose([{ ...translation, suggestion: 'Holder PLA M3 -2.5mm' }], p)).toMatchObject([{ kind: 'inspect', after: null }]);
  expect(propose([translation], { ...p, title: 'Reviewed' })).toEqual([]);
});
