import { expect, it } from 'vitest';
import type { LegacyImportProject } from '@print-pantry/contracts';
import { validateOrganization, organizationImages } from './ai-organization.js';

const project: LegacyImportProject = { key: 'project', sourcePath: 'Tools', name: 'Holder', category: null, linked: false, status: 'planned', directories: [], blockers: [], warnings: [], files: [
  { id: 'first', path: 'models/one.stl', originalPath: 'one.STL', size: 12, hash: null },
  { id: 'second', path: 'models/two.stl', originalPath: 'two.STL', size: 12, hash: null },
] };
const proposal = () => ({ projects: [{ key: 'project', name: 'Desk holder', category: 'Tools/Desk', paths: project.files.map(({ id, path }) => ({ id, path })) }] });
function proposePath(originalPath: string, current: string, path: string) {
  const plan = { ...project, files: [{ ...project.files[0], originalPath, path: current }] };
  const response = { ...proposal().projects[0], englishTitle: null, paths: [{ id: 'first', path }] };
  return validateOrganization(JSON.stringify({ projects: [response] }), [plan], false, true)[0].paths[0].path;
}

it.each([
  ['files/part.STL', 'models/part.stl', 'invented/part.stl'],
  ['part.stl', 'models/part.stl', 'part.stl'],
  ['part.stl', 'custom/part.stl', 'custom/other/part.stl'],
  ['README.pdf', 'docs/README.pdf', 'models/README.pdf'],
  ['README.pdf', 'docs/README.pdf', 'README.pdf'],
  ['README.md', 'README.md', 'docs/README.md'],
  ['project.json', 'docs/source-project.json', 'models/source-project.json'],
  ['notes.bin', 'docs/notes.bin', 'notes.bin'],
  ['cover.png', 'images/cover.png', 'docs/cover.png'],
  ['part.gcode', 'exports/part.gcode', 'models/part.gcode'],
  ['pack.ZIP', 'zip/backup/pack.zip', 'zip/pack.zip'],
  ['pack.zip', 'zip/backup/pack.zip', 'zip/backup-old/pack.zip'],
])('rejects new AI filing of %s from %s to %s', (original, current, path) => {
  expect(() => proposePath(original, current, path)).toThrow('folder');
});

it.each([
  ['part.step', 'custom/part.step', 'models/Large/part.step'],
  ['part.stl', 'models/part.stl', 'models/Small/part.stl'],
  ['part.stl', 'My parts/Part_A.stl', 'My parts/Part-A.stl'],
  ['part.stl', 'My parts/part.stl', 'My parts/part.stl'],
  ['README.pdf', 'README.pdf', 'docs/README.pdf'],
  ['LICENSE-MIT.txt', 'docs/LICENSE-MIT.txt', 'LICENSE-MIT.txt'],
  ['source.url', 'links/source.url', 'source.url'],
  ['design.webloc', 'docs/design.webloc', 'design.webloc'],
  ['part.gcode', 'models/part.gcode', 'exports/part.gcode'],
  ['cover.png', 'custom/cover.png', 'images/cover.png'],
  ['pack.ZIP', 'archives/pack.ZIP', 'zip/backup/Large/pack.zip'],
])('offers %s from %s to %s without requiring the current plan to be canonical', (original, current, path) => {
  expect(proposePath(original, current, path)).toBe(path);
});

it('still validates previously saved proposals with or without English titles under their original filing rules', () => {
  const saved = proposal().projects[0];
  saved.paths[0].path = 'old-layout/one.stl';
  for (const entry of [saved, { ...saved, englishTitle: null }]) {
    expect(validateOrganization(JSON.stringify({ projects: [entry] }), [project], false)[0].paths).toEqual(saved.paths);
  }
});
it('validates a complete proposal without mutating the current plan', () => {
  expect(validateOrganization(JSON.stringify(proposal()), [project], false)[0].name).toBe('Desk holder');
  expect(project.name).toBe('Holder');
});
it('keeps an English suggestion separate from the canonical title and validates it before review', () => {
  const original = { ...project, name: 'Halter M3' };
  const value = { ...proposal().projects[0], englishTitle: 'Holder M3' };
  expect(validateOrganization(JSON.stringify({ projects: [value] }), [original], true)[0]).toMatchObject({
    name: 'Halter M3', englishTitle: 'Holder M3', paths: value.paths,
  });
  const translated = { ...value, paths: value.paths.map((path) => ({ ...path, path: path.path.replace('one', 'uno') })) };
  expect(() => validateOrganization(JSON.stringify({ projects: [translated] }), [original], false)).toThrow('rewrote a filename');
  for (const englishTitle of [42, 'unclean\nname', 'x'.repeat(257)]) {
    expect(() => validateOrganization(JSON.stringify({ projects: [{ ...value, englishTitle }] }), [original], true)).toThrow('English title');
  }
  const signed = { ...original, name: 'Halter M3 +2.5 mm' };
  for (const englishTitle of ['Holder M3 -2.5 mm', 'Holder M5 +2.5 mm', 'Holder M3 2.5 mm']) {
    expect(() => validateOrganization(JSON.stringify({ projects: [{ ...value, englishTitle }] }), [signed], true)).toThrow('identifiers');
  }
  expect(validateOrganization(JSON.stringify({ projects: [{ ...value, englishTitle: 'Bracket M3 +2.5 mm' }] }),
    [{ ...signed, englishTitle: 'Reviewed holder M3 +2.5 mm' }], true)[0].englishTitle).toBe('Reviewed holder M3 +2.5 mm');
  for (const [source, alias] of [['±2 mm', '2 mm'], ['±.5 mm', '+.5 mm'], ['+45°', '+45'], ['X +2 mm Y -3 mm', 'X -3 mm Y +2 mm']]) {
    expect(() => validateOrganization(JSON.stringify({ projects: [{ ...value, englishTitle: alias }] }), [{ ...original, name: source }], true)).toThrow('identifiers');
  }
});
it('allows removal of repeated copy noise but not signed or decimal filename data', () => {
  const check = (before: string, after: string) => validateOrganization(JSON.stringify({ projects: [{
    ...proposal().projects[0], englishTitle: null, paths: [{ id: 'first', path: `${after}.stl` }],
  }] }), [{ ...project, files: [{ ...project.files[0], path: `${before}.stl` }] }], false);
  expect(() => check('Offset -5mm (1) (1) final-FINAL', 'Offset -5mm')).not.toThrow();
  for (const [before, after] of [['Offset -5mm (1) (1)', 'Offset 5mm'], ['Offset 0.4mm final-FINAL', 'Offset 04mm'],
    ['offset+2.5mm', 'offset-2.5mm'], ['Offset -.5mm (1) (1) final-FINAL', 'Offset +.5mm'], ['Offset .5mm', 'Offset 5mm'], ['Offset (1)', 'Offset']]) {
    expect(() => check(before, after)).toThrow('rewrote a filename');
  }
});
it('accepts encoded separators in older plans without losing numeric signs or meaningful punctuation', () => {
  function check(before: string, after: string) {
    const original = { ...project, name: before, files: [{ ...project.files[0], path: `models/${before}.stl` }] };
    return validateOrganization(JSON.stringify({ projects: [{
      key: original.key, category: null, englishTitle: null, name: after, paths: [{ id: 'first', path: `models/${after}.stl` }],
    }] }), [original], false, true)[0];
  }
  for (const [before, after] of [
    ['Board+Game+Tray', 'Board Game Tray'],
    ['2020+Camera+V2+Pivot', '2020 Camera V2 Pivot'],
    ['Halter+Links+V2.1', 'Halter Links V2.1'],
    ['Rotor+Wheel+-+4+Rings+-+250806', 'Rotor Wheel - 4 Rings - 250806'],
    ['Shelf #1 (+Video Tutorial)', 'Shelf #1 (+ Video Tutorial)'],
  ]) expect(check(before, after)).toMatchObject({ name: after, paths: [{ path: `models/${after}.stl` }] });
  for (const [before, after] of [
    ['Case + Tile', 'Case Tile'], ['PLA+ v2', 'PLA v2'], ['Pi B+ Case', 'Pi B Case'],
    ['Tool #3', 'Tool 3'], ['A+B', 'AB'], ['Part +2.5mm', 'Part 2.5mm'],
    ['Mount+Arm+2mm', 'Mount Arm 2mm'], ['Rotor+Wheel+-+4+Rings', 'Rotor Wheel - 5 Rings'],
    ['Case + Tile', 'Case+ Tile'], ['Pi B+ Case', 'Pi B + Case'],
    ['Halter+Links+V2.1', 'Halter Links V2.2'], ['Desk Cable Tray', 'Desk+Cable+Tray'],
  ]) expect(() => check(before, after)).toThrow('filename');
});

it('keeps technical symbols in titles even when a provider suggests otherwise', () => {
  const original = { ...project, name: 'Halter PLA+ M3' };
  const value = { ...proposal().projects[0], name: 'Halter PLA M3', englishTitle: null };
  const validate = (englishTitle: string | null) => validateOrganization(JSON.stringify({ projects: [
    { ...value, englishTitle },
  ] }), [original], false, true)[0];
  expect(validate(null).name).toBe(original.name);
  expect(validate('Holder PLA+ M3').englishTitle).toBe('Holder PLA+ M3');
  expect(() => validate('Holder PLA M3')).toThrow('identifiers');
  expect(() => validate('Holder PLA M3+')).toThrow('identifiers');
  const versioned = { ...original, name: 'Halter+Links+V2.1' };
  const translation = { ...value, name: 'Halter Links V2.1', englishTitle: 'Holder Left V2.1' };
  expect(validateOrganization(JSON.stringify({ projects: [translation] }), [versioned], false, true)[0])
    .toMatchObject({ name: translation.name, englishTitle: translation.englishTitle });
});
it('rejects omitted files, invented identities, unsafe paths and collisions', () => {
  for (const path of ['../outside.stl', 'models/one.stl', 'models/new.exe', 'project.json']) {
    const value = proposal(); value.projects[0].paths[1].path = path;
    expect(() => validateOrganization(JSON.stringify(value), [project], false)).toThrow();
  }
  const missing = proposal(); missing.projects[0].paths.pop();
  expect(() => validateOrganization(JSON.stringify(missing), [project], false)).toThrow('every file');
  const invented = proposal(); invented.projects[0].paths[0].id = 'invented';
  expect(() => validateOrganization(JSON.stringify(invented), [project], false)).toThrow('identities');
  expect(() => validateOrganization('not JSON', [project], false)).toThrow('JSON');
});
it('preserves linked resources and explicit keep-layout choices', () => {
  const value = { ...proposal().projects[0], englishTitle: null };
  value.paths[0].path = 'models/One.stl';
  const text = JSON.stringify({ projects: [value] });
  expect(() => validateOrganization(text, [{ ...project, linked: true }], false, true)).toThrow('protected');
  expect(() => validateOrganization(text, [project], true, true)).toThrow('protected');
});
it('rejects a renamed backup but permits ordinary ZIP filename cleanup', () => {
  expect(() => proposePath('Backups/holder.stl', 'zip/backup/holder.stl', 'zip/backup/Holder.stl')).toThrow('protected backup destination');
  expect(() => proposePath('holder_backup.zip', 'old/holder_backup.zip', 'zip/backup/holder_backup.zip')).toThrow('protected backup destination');
  expect(proposePath('holder-v2.ZIP', 'zip/backup/holder-v2.ZIP', 'zip/backup/holder-v2.zip')).toBe('zip/backup/holder-v2.zip');
});
it('rejects non-images and unrelated render identities', () => {
  expect(() => organizationImages([{ fileId: 'first', data: Buffer.from('not png').toString('base64') }], [project])).toThrow();
  expect(() => organizationImages([{ fileId: 'outside', data: 'abcd' }], [project])).toThrow();
});