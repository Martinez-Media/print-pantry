import { expect, it } from 'vitest';
import type { LegacyImportProject } from '@print-pantry/contracts';
import { validateOrganization, organizationImages, organizationInstructions } from './ai-organization.js';

const project: LegacyImportProject = { key: 'project', sourcePath: 'Tools', name: 'Holder', category: null, linked: false, status: 'planned', directories: [], blockers: [], warnings: [], files: [
  { id: 'first', path: 'models/one.stl', originalPath: 'one.STL', size: 12, hash: null },
  { id: 'second', path: 'models/two.stl', originalPath: 'two.STL', size: 12, hash: null },
] };
const proposal = () => ({ projects: [{ key: 'project', name: 'Desk holder', category: 'Tools/Desk', paths: project.files.map(({ id, path }) => ({ id, path })) }] });
it('instructs minimal filename cleanup within the canonical filing layout', () => {
  for (const rule of [
    'Prioritize filename sanitization. Keep valid names and destinations unchanged.',
    'use only models/', 'images/ (independent images)', 'docs/ (documentation and unclassified support files)', 'exports/ (printer/machine output)',
    'Root files are limited to recognized README', 'source.url or *.webloc', 'docs/source-project.json',
    'zip/backup/ (ZIP archives and explicitly identified backups)',
    'Do not invent archive folders beyond zip/backup/, links or format-only folders.',
    'Leave uncertain files at their current destinations.',
    'For linked projects or preserve layout, retain every destination path exactly; this overrides all renaming/filing advice.',
    'Return every project key and file ID exactly once, including unchanged files.',
  ]) expect(organizationInstructions).toContain(rule);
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
it('instructs the model to leave backups untouched without ignoring ordinary archives or variants', () => {
  expect(organizationInstructions).toContain('Ignore clearly identified backup files');
  expect(organizationInstructions).toContain("Return each backup's file ID and current destination path exactly unchanged");
  expect(organizationInstructions).toContain('do not rename, move, inspect or use it to infer project naming/categories/grouping');
  expect(organizationInstructions).toContain('This overrides filename sanitization and filing advice.');
  expect(organizationInstructions).toContain('A ZIP extension, timestamp, version or variant alone does not identify a backup.');
  expect(organizationInstructions).toContain('Deterministic standardization places ZIPs and backups together in zip/backup/; retain those placements.');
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
  const value = proposal(); value.projects[0].paths[0].path = 'models/renamed.stl';
  expect(() => validateOrganization(JSON.stringify(value), [{ ...project, linked: true }], false)).toThrow('protected');
  expect(() => validateOrganization(JSON.stringify(value), [project], true)).toThrow('protected');
});
it('rejects a renamed backup but permits ordinary ZIP filename cleanup', () => {
  const archived = { ...project, files: [
    { id: 'backup', path: 'zip/backup/holder.stl', originalPath: 'Backups/holder.stl', size: 12, hash: null },
    { id: 'archive', path: 'zip/backup/holder-v2.ZIP', originalPath: 'holder-v2.ZIP', size: 12, hash: null },
  ] };
  const value = proposal();
  value.projects[0].paths = [{ id: 'backup', path: 'zip/backup/renamed.stl' }, { id: 'archive', path: 'zip/backup/holder-v2.zip' }];
  expect(() => validateOrganization(JSON.stringify(value), [archived], false)).toThrow('protected backup destination');
  value.projects[0].paths[0].path = archived.files[0].path;
  expect(validateOrganization(JSON.stringify(value), [archived], false)[0].paths).toEqual(value.projects[0].paths);
});
it('rejects non-images and unrelated render identities', () => {
  expect(() => organizationImages([{ fileId: 'first', data: Buffer.from('not png').toString('base64') }], [project])).toThrow();
  expect(() => organizationImages([{ fileId: 'outside', data: 'abcd' }], [project])).toThrow();
});