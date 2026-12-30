import { randomBytes, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { cp, mkdtemp, mkdir, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDatabase, createPool, runMigrations } from '@print-pantry/db';
import { createLibraryIndexer, read3mfThumbnailFromHandle } from '@print-pantry/indexer';
import sharp from 'sharp';
import { fixtureZip } from './import-fixture.js';
import type { LegacyImportSession } from '@print-pantry/contracts';
import { createLegacyImportService, discoverLegacyLibrary, planLegacySelection, type LegacyImportEntry } from './library-import.js';
import { buildServer } from './server.js';
import { hashPassword } from './auth.js';
import { createAiSettingsService } from './ai-settings.js';
import { validateOrganization } from './ai-organization.js';
import { openManagedFile } from './files.js';

vi.mock(import('node:fs/promises'), { spy: true });

const roots: string[] = [];
async function fixture(files: Record<string, string>) {
  const root = await mkdtemp(join(tmpdir(), 'pantry-library-import-'));
  roots.push(root);
  for (const [path, contents] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), contents);
  }
  return root;
}
function suggested(node: LegacyImportEntry): string[] {
  return [...(node.suggested ? [node.path] : []), ...node.children.flatMap(suggested)];
}
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

it('finds project roots at inconsistent depths and keeps nested variants together', async () => {
  const root = await fixture({
    'Holder/holder.stl': 'mesh',
    'Home/Workshop/Tools/Drill/README.md': 'Instructions',
    'Home/Workshop/Tools/Drill/files/Small/part.stl': 'small',
    'Home/Workshop/Tools/Drill/files/Large/part.step': 'large',
  });
  const discovery = await discoverLegacyLibrary(root);
  expect(suggested(discovery.tree)).toEqual(['Holder', 'Home/Workshop/Tools/Drill']);
  expect(discovery.tree.fileCount).toBe(4);
  expect(await readFile(join(root, 'Holder/holder.stl'), 'utf8')).toBe('mesh');
});

it('does not turn category documentation into a project or merge independently documented children', async () => {
  const root = await fixture({
    'Home/README.md': 'Collection notes',
    'Home/One/README.md': 'One', 'Home/One/one.stl': 'one',
    'Home/Two/README.md': 'Two', 'Home/Two/two.stl': 'two',
    'Other/Docs/README.md': 'Not a print',
  });
  expect(suggested((await discoverLegacyLibrary(root)).tree)).toEqual(['Home/One', 'Home/Two']);
});

it('reports unsafe entries without following links and ignores operating-system metadata', async () => {
  const root = await fixture({ 'Print/part.stl': 'mesh', 'Print/.DS_Store': 'metadata', 'Print/._part.stl': 'metadata' });
  await symlink('/etc', join(root, 'Print', 'external'));
  const discovery = await discoverLegacyLibrary(root);
  expect(discovery.files.map((file) => file.path)).toEqual(['Print/part.stl']);
  expect(discovery.issues).toEqual([{ path: 'Print/external', message: 'This entry cannot be imported safely.' }]);
});

it('fingerprints changed inputs and respects explicit ignored directories', async () => {
  const root = await fixture({ 'Print/part.stl': 'mesh', 'private/part.stl': 'private' });
  const first = await discoverLegacyLibrary(root, ['private']);
  await writeFile(join(root, 'Print/part.stl'), 'changed mesh');
  const second = await discoverLegacyLibrary(root, ['private']);
  expect(first.fingerprint).not.toBe(second.fingerprint);
  expect(second.tree.fileCount).toBe(1);
});

it('captures ancestor categories and sanitizes independent files without losing nested variants', async () => {
  const root = await fixture({
    'Home_Tools/Workshop/Drill_Holder/README.md': 'Read me',
    'Home_Tools/Workshop/Drill_Holder/files/Small/Part_02.STL': 'small',
    'Home_Tools/Workshop/Drill_Holder/files/Large/Part:10.STEP': 'large',
    'Home_Tools/Workshop/Drill_Holder/photo.PNG': 'image',
  });
  const [plan] = planLegacySelection(await discoverLegacyLibrary(root), ['Home_Tools/Workshop/Drill_Holder'], 'standardize');
  expect(plan).toMatchObject({ name: 'Drill Holder', category: 'Home Tools/Workshop', blockers: [] });
  expect(plan.files.map((file) => file.path).sort()).toEqual([
    'README.md', 'images/photo.png', 'models/Large/Part 10.step', 'models/Small/Part 02.stl',
  ]);
});

it('pairs only unique cross-format matches without collapsing dimensions or variants', async () => {
  const root = await fixture({
      'Project/Small/stl/Body-v2.STL': 'mesh', 'Project/Small/steps/body_v2.step': 'source',
      'Project/Large/Body-v2.STL': 'other variant', 'Project/Large/body_v3.step': 'other revision',
      'Project/Body_2mm.STL': 'two', 'Project/Body_20mm.step': 'twenty',
      'Project/parts/lid.stl': 'a', 'Project/stls/LID.STL': 'b', 'Project/Lid.step': 'c',
  });
  const [plan] = planLegacySelection(await discoverLegacyLibrary(root), ['Project'], 'standardize');
  expect(plan.partMatches).toEqual(expect.arrayContaining([
      expect.objectContaining({ status: 'paired', paths: expect.arrayContaining(['Small/stl/Body-v2.STL', 'Small/steps/body_v2.step']) }),
      expect.objectContaining({ status: 'review', paths: expect.arrayContaining(['parts/lid.stl', 'stls/LID.STL', 'Lid.step']) }),
  ]));
  expect(plan.partMatches).toHaveLength(2);
  expect(plan.files.filter((file) => file.originalPath.startsWith('Small/')).map((file) => file.path.split('/').at(-1)).sort()).toEqual(['body v2.step', 'body v2.stl']);
});

it('preserves signs, fractional dimensions and distinct numeric variants in standardized names', async () => {
  const names = ['Offset -5mm.stl', 'Offset 5mm.step', 'Gap -.25mm.stl', 'Gap .25mm.step',
    '幅 +0.5mm.stl', '幅 0.5mm.step', 'Arm-2.stl', 'Arm_2.step', 'Öse 02.stl', 'Öse 2.stp',
    'Mount_+5mm/plate.stl', 'Mount_5mm/plate.step', 'Tilt_-1.5.stl', 'Tilt -1.5.step'];
  const root = await fixture(Object.fromEntries(names.map((name) => [`Project/${name}`, name])));
  const [plan] = planLegacySelection(await discoverLegacyLibrary(root), ['Project'], 'standardize');
  expect(plan.partMatches).toEqual([{ status: 'paired', label: 'Tilt -1.5', paths: expect.arrayContaining(['Tilt_-1.5.stl', 'Tilt -1.5.step']) }]);
  expect(plan.files.map((file) => file.path).sort()).toEqual(names.map((name) => `models/${name.replaceAll('_', ' ')}`).sort());
  expect(plan.blockers).toEqual([]);
});

it('decodes strong plus-separated names once, preserving ambiguous signs, backups, dependencies and layout', async () => {
  const folder = '2020+Camera+V2+Mount';
  const names = ['Rotor+Wheel+-+4+Rings+-+250806.3mf', 'Pivot+Mount+Arm.STL', 'Pivot_Mount_Arm.step',
    'PLA+ v2.stl', 'Case + Tile.stl', 'Pi B+ Case.stl', 'C++ Fixture.stl', 'Gap+2.5mm.stl', 'A+B+C.stl',
    'Fit+Test+2mm.stl', 'Box+Lid+Clip_backup.zip', 'Left+Side+Plate/part.stl'];
  const root = await fixture({ ...Object.fromEntries(names.map(name => [`${folder}/${name}`, name])),
    'Kit/Body+Part+One.obj': 'mesh', 'Kit/Map+For+Part.png': 'texture' });
  const discovery = await discoverLegacyLibrary(root);
  const [plan, linked] = planLegacySelection(discovery, [folder, 'Kit'], 'standardize');
  expect(plan.name).toBe('2020 Camera V2 Mount');
  expect(plan.sourcePath).toBe(folder);
  expect(plan.partMatches).toMatchObject([{ label: 'Pivot Mount Arm', status: 'paired' }]);
  const files = new Map(plan.files.map(f => [f.originalPath, f.path]));
  expect(files.get(names[0])).toBe('models/Rotor Wheel - 4 Rings - 250806.3mf');
  expect(files.get(names[1])).toBe('models/Pivot Mount Arm.stl');
  for (const name of names.slice(3, 10)) expect(files.get(name)).toBe(`models/${name}`);
  expect(files.get(names[10])).toBe('zip/backup/Box+Lid+Clip backup.zip');
  expect(files.get(names[11])).toBe('models/Left+Side+Plate/part.stl');
  expect(linked.files.every(f => f.path === `models/${f.originalPath}`)).toBe(true);
  const [preserved] = planLegacySelection(discovery, [folder], 'preserve');
  expect(preserved.files.every(f => f.path === f.originalPath)).toBe(true);
  expect(preserved.name).toBe(folder);
});

it('surfaces a collision after decoding rather than merging distinct inputs', async () => {
  const root = await fixture({ 'Kit/Top+Panel+Clip.stl': 'one', 'Kit/Top Panel Clip.stl': 'two' });
  const [project] = planLegacySelection(await discoverLegacyLibrary(root), ['Kit'], 'standardize');
  expect(project.files).toHaveLength(2);
  expect(project.blockers.join(' ')).toContain('same destination');
});

it('does not pair material or product suffixes with a different model', async () => {
  const stems = ['Pi3B', 'RPi3B', 'ePLA'];
  const files = stems.flatMap(stem => [`${stem}+Case+Lid.stl`, `${stem} Case Lid.step`]);
  const root = await fixture(Object.fromEntries(files.map(name => [`Kit/${name}`, 'part'])));
  const [plan] = planLegacySelection(await discoverLegacyLibrary(root), ['Kit'], 'standardize');
  expect(plan.partMatches).toEqual([]);
  expect(plan.files.map(f => f.path).sort()).toEqual(files.map(name => `models/${name}`).sort());
});

it('orders confirmed pairs by part without changing variant directories or keep-layout destinations', async () => {
  const names = ['Large/stl/2.stl', 'Small/steps/2.step', 'Small/stl/2.stl', 'Small/steps/10.step', 'Small/stl/10.stl'];
  const root = await fixture(Object.fromEntries(names.map((name) => [`Project/${name}`, name])));
  const discovery = await discoverLegacyLibrary(root);
  for (const layout of ['standardize', 'preserve'] as const) {
    const [plan] = planLegacySelection(discovery, ['Project'], layout);
    expect(plan.files.map((file) => file.originalPath)).toEqual(names);
    expect(plan.files.map((file) => file.path)).toEqual(names.map((name) => layout === 'preserve' ? name : `models/${name}`));
  }
});

it('applies discovery depth limits inside the requested scope, not unrelated folders', async () => {
  const root = await fixture({ 'Small/part.stl': 'mesh', [`Unrelated/${'nested/'.repeat(30)}part.stl`]: 'deep' });
  await expect(discoverLegacyLibrary(root)).rejects.toThrow('24-level');
  expect((await discoverLegacyLibrary(root, [], 'Small')).files.map((file) => file.path)).toEqual(['Small/part.stl']);
  await expect(discoverLegacyLibrary(root, [], '../elsewhere')).rejects.toThrow('relative folder');
  await symlink(join(root, 'Small'), join(root, 'alias'));
  await expect(discoverLegacyLibrary(root, [], 'alias')).rejects.toThrow('changed during discovery');
});

it('standardizes ZIPs and explicit backups into the same bucket without changing source bytes', async () => {
  const source = {
    'Project/part.stl': 'mesh', 'Project/docs/misc/Download.ZIP': 'archive',
    'Project/zip/backup/saved.zip': 'saved archive', 'Project/backups/old.stl': 'old mesh',
    'Project/part_backup.OBJ': 'backup model', 'Project/guide backup.html': 'backup page',
    'Project/files/part.bak': 'backup', 'Project/Small/package.zip': 'small',
    'Project/Large/package.zip': 'large', 'Project/Backplate_V2.STL': 'not backup',
  };
  const root = await fixture(source);
  const discovery = await discoverLegacyLibrary(root);
  const [plan] = planLegacySelection(discovery, ['Project'], 'standardize');
  expect(plan).toMatchObject({ linked: false, blockers: [] });
  expect(plan.files.map((file) => file.path).sort()).toEqual([
    'models/Backplate V2.stl', 'models/part.stl', 'zip/backup/Download.zip',
    'zip/backup/Large/package.zip', 'zip/backup/Small/package.zip', 'zip/backup/guide backup.html',
    'zip/backup/old.stl', 'zip/backup/part backup.obj', 'zip/backup/part.bak', 'zip/backup/saved.zip',
  ]);
  const [preserved] = planLegacySelection(discovery, ['Project'], 'preserve');
  expect(preserved.files.every((file) => file.path === file.originalPath)).toBe(true);
  for (const [path, contents] of Object.entries(source)) expect(await readFile(join(root, path), 'utf8')).toBe(contents);
});

it.each(['model.obj', 'guide.html'])('keeps archives and backups with genuine linked resources: %s', async (linked) => {
  const root = await fixture({ [`Project/${linked}`]: 'linked', 'Project/files/part_backup.stl': 'backup',
    'Project/docs/package.zip': 'archive', 'Project/project.json': '{}' });
  const [plan] = planLegacySelection(await discoverLegacyLibrary(root), ['Project'], 'standardize');
  expect(plan).toMatchObject({ linked: true, blockers: [] });
  const folder = linked.endsWith('.html') ? 'docs' : 'models';
  expect(plan.files.every((file) => file.path === `${folder}/${file.originalPath}`)).toBe(true);
});

it('blocks overlapping roots, arbitrary paths, unsafe descendants and empty selections', async () => {
  const root = await fixture({ 'Project/files/part.stl': 'mesh' });
  const discovery = await discoverLegacyLibrary(root);
  for (const selection of [['Project', 'Project/files'], ['../outside'], []]) {
    expect(() => planLegacySelection(discovery, selection, 'standardize')).toThrow();
  }
  await symlink('/etc', join(root, 'Project', 'unsafe'));
  expect(() => planLegacySelection(discovery, ['Project'], 'preserve')).not.toThrow();
  expect(() => planLegacySelection({ ...discovery, issues: [{ path: 'Project/unsafe', message: 'Unsafe' }] }, ['Project'], 'preserve')).toThrow('unsafe');
});

it('keeps linked model and HTML resources together and leaves unsafe linked renames blocked', async () => {
  const root = await fixture({
    'Assembly/Parts/model.OBJ': 'mtllib model.mtl', 'Assembly/Parts/model.mtl': 'map_Kd ../Textures/Color.PNG',
    'Assembly/Textures/Color.PNG': 'texture', 'Assembly/guide.html': 'Parts/model.OBJ',
    'Unsafe/model:1.obj': 'linked',
  });
  const discovery = await discoverLegacyLibrary(root);
  const [plan] = planLegacySelection(discovery, ['Assembly'], 'standardize');
  expect(plan.linked).toBe(true);
  expect(plan.files.map((file) => file.path).sort()).toEqual([
    'models/Parts/model.OBJ', 'models/Parts/model.mtl', 'models/Textures/Color.PNG', 'models/guide.html',
  ]);
  expect(plan.blockers).toEqual([]);
  expect(planLegacySelection(discovery, ['Unsafe'], 'standardize')[0].blockers.length).toBe(1);
});

it('leaves case-insensitive destination collisions for explicit review', async () => {
  const root = await fixture({ 'Print/Part.stl': 'one', 'Print/part.STL': 'two' });
  const [plan] = planLegacySelection(await discoverLegacyLibrary(root), ['Print'], 'standardize');
  expect(plan.files).toHaveLength(2);
  expect(plan.blockers.join(' ')).toContain('same destination');
});

it.each(['standardize', 'preserve'] as const)('reserves the root manifest and detects sidecar conflicts in %s layout', async (layout) => {
  const root = await fixture({
    'Kit/PROJECT.json': '{}', 'Kit/part.stl': 'mesh', 'Kit/nested/project.json': '{}',
    'Conflict/project.json': '{}', 'Conflict/docs/source-project.json': '{}', 'Conflict/part.stl': 'mesh',
  });
  const [kit, conflict] = planLegacySelection(await discoverLegacyLibrary(root), ['Kit', 'Conflict'], layout);
  expect(kit.blockers).toEqual([]);
  expect(kit.files.find(file => file.originalPath === 'PROJECT.json')?.path).toBe('docs/source-project.json');
  expect(kit.files.find(file => file.originalPath === 'nested/project.json')?.path)
    .toBe(layout === 'standardize' ? 'docs/nested/project.json' : 'nested/project.json');
  expect(conflict.blockers.join(' ')).toContain('same destination');
});

it('reviews empty-directory portability and file conflicts before preserving layout', async () => {
  const root = await fixture({ 'Unsafe/part.stl': 'mesh', 'Conflict/empty': 'file', 'Case/part.stl': 'mesh' });
  await mkdir(join(root, 'Unsafe/bad:name'));
  await mkdir(join(root, 'Conflict/EMPTY'));
  await mkdir(join(root, 'Case/Empty'));
  await mkdir(join(root, 'Case/empty'));
  await mkdir(join(root, 'Manifest/PROJECT.json'), { recursive: true });
  await writeFile(join(root, 'Manifest/part.stl'), 'mesh');
  const discovery = await discoverLegacyLibrary(root);
  expect(planLegacySelection(discovery, ['Manifest'], 'preserve')[0].blockers.join(' ')).toContain('reserved');
  expect(planLegacySelection(discovery, ['Unsafe'], 'preserve')[0].blockers.join(' ')).toContain('nonportable');
  expect(planLegacySelection(discovery, ['Conflict'], 'preserve')[0].blockers.join(' ')).toContain('preserved directory');
  expect(planLegacySelection(discovery, ['Case'], 'preserve')[0].blockers.join(' ')).toContain('same portable destination');
  expect(planLegacySelection(discovery, ['Unsafe', 'Conflict', 'Case'], 'standardize').every((project) => !project.blockers.length)).toBe(true);
});

it('blocks a thirteenth project-relative component for files and preserved empty directories during review', async () => {
  const nested = 'a/b/c/d/e/f/g/h/i/j/k/l';
  const root = await fixture({ [`Deep/${nested}/part.stl`]: 'mesh', 'Empty/part.stl': 'mesh' });
  await mkdir(join(root, 'Empty', nested, 'extra'), { recursive: true });
  const plans = planLegacySelection(await discoverLegacyLibrary(root), ['Deep', 'Empty'], 'preserve');
  for (const plan of plans) expect(plan.blockers.join(' ')).toContain('filename/depth limits');
});

describe('saved operator library imports', () => {
  const database = process.env.TEST_DATABASE_URL;
  if (!database || new URL(database).pathname !== '/print_pantry_test') throw new Error('An isolated test database is required');
  const pool = createPool(database);
  const actor = randomUUID();
  const requester = randomUUID();
  const username = `legacy-${randomUUID().slice(0, 8)}`;
  let source: string;
  let intake: string;
  let managed: string;
  let server: ReturnType<typeof buildServer>;
  let service: ReturnType<typeof createLegacyImportService>;
  let cookie: string;
  let requesterCookie: string;
  beforeAll(async () => {
    await runMigrations(database);
    const password = await hashPassword('Synthetic legacy import password');
    await pool.query('INSERT INTO users(id,username,password_hash,role) VALUES($1,$2,$3,$4),($5,$6,$3,$7)',
      [actor, username, password, 'operator', requester, `${username}-member`, 'requester']);
  });
  beforeEach(async () => {
    source = await fixture({ 'Home/Holder/README.md': 'Instructions', 'Home/Holder/files/Part_02.STL': 'synthetic mesh' });
    await mkdir(join(source, 'Home/Holder/empty'));
    intake = await fixture({});
    managed = await fixture({});
    const options = { root: source, importStorage: { intakeRoot: intake, managedRoot: managed } };
    service = createLegacyImportService(pool, options);
    server = buildServer(pool, { ...options, pool, managedRoot: managed, secureCookie: false, read3mfThumbnail: read3mfThumbnailFromHandle,
      indexer: { getStatus: () => ({ running: false, lastScan: null }), rescan: async () => { throw new Error('Tests never scan real libraries'); } } });
    for (const name of [username, `${username}-member`]) {
      const response = await server.inject({ method: 'POST', url: '/auth/login', payload: { username: name, password: 'Synthetic legacy import password' } });
      expect(response.statusCode).toBe(200);
      const value = response.headers['set-cookie']!.toString().split(';')[0];
      if (name === username) cookie = value; else requesterCookie = value;
    }
  });
  afterEach(async () => {
    await server.close();
    await pool.query('DELETE FROM legacy_import_sessions WHERE created_by=$1', [actor]);
    await pool.query('DELETE FROM sessions WHERE user_id=ANY($1::uuid[])', [[actor, requester]]);
  });
  afterAll(async () => { await pool.query('DELETE FROM users WHERE id=ANY($1::uuid[])', [[actor, requester]]); await pool.end(); });

  async function create() {
    const response = await server.inject({ method: 'POST', url: '/library/imports', headers: { cookie }, payload: { id: randomUUID() } });
    expect(response.statusCode, response.body).toBe(200);
    return response.json<LegacyImportSession>();
  }
  async function command(session: LegacyImportSession, action: string, body = {}) {
    const response = await server.inject({ method: 'POST', url: `/library/imports/${session.id}/${action}`, headers: { cookie },
      payload: { expectedRevision: session.revision, ...body } });
    expect(response.statusCode, response.body).toBe(200);
    return response.json<LegacyImportSession>();
  }
  async function plan() {
    const session = await command(await create(), 'selection', { roots: ['Home/Holder'], layout: 'standardize' });
    return command(session, 'plan');
  }
  function restart() {
    return createLegacyImportService(pool, { root: source, importStorage: { intakeRoot: intake, managedRoot: managed } });
  }

  it('blocks disguised files during review and keeps the findings through edits and preparation', async () => {
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO9ZlHkAAAAASUVORK5CYII=', 'base64');
    const binary = Buffer.alloc(134);
    binary.writeUInt32LE(1, 80);
    const cases = [
      ['thumbnail.stl', png, 'PNG'],
      ['not-a-model.stl', '<!DOCTYPE html>\n<html>Download failed</html>', 'HTML'],
      ['solid.3mf', 'ISO-10303-21;\nHEADER;\nFILE_SCHEMA((\'AP214\'));\nENDSEC;\nEND-ISO-10303-21;', 'STEP'],
      ['mesh.step', binary, 'binary STL'],
      ['empty.step', Buffer.alloc(84), 'binary STL'],
      ['drawing.3mf', Buffer.from('\uFEFF\u0effSketchUp Model', 'utf16le'), 'SketchUp'],
      ['missing.jpg', '', 'empty'],
      ['placeholder.3mf', '3MF acceptance placeholder\nproject=test', 'placeholder'],
      ['fixture.gcode', '; Test acceptance fixture\nG21\nG90', 'placeholder'],
      ['photo.png', Buffer.from([255, 216, 255, 224, 0, 16, 74, 70, 73, 70, 0]), 'JPEG'],
    ] as const;
    for (const [name, bytes] of cases) await writeFile(join(source, 'Home/Holder/files', name), bytes);
    const session = await plan();
    const project = session.projects[0];
    for (const [name, , reason] of cases) {
      expect(project.blockers.some(message => message.includes(name) && message.includes(reason)), name).toBe(true);
    }
    const edited = await command(session, 'edit', { key: project.key, name: 'Edited title', category: null, paths: [] });
    expect(edited.projects[0].blockers).toEqual(project.blockers);
    await expect(restart().organize(session.id, edited.revision)).rejects.toMatchObject({ status: 409 });
    await pool.query(`UPDATE legacy_import_sessions SET snapshot=snapshot
      #- '{session,projects,0,evidence,formatIssues}' #- '{session,projects,0,blockers}'
      WHERE id=$1`, [session.id]);
    await expect(restart().organize(session.id, edited.revision)).rejects.toThrow('Start a new import');
    expect(await readdir(intake)).toEqual([]);
    expect(await readFile(join(source, 'Home/Holder/files/thumbnail.stl'))).toEqual(png);
  });

  it('does not mistake a binary STL header for an HTML file or inspect backup content as a model', async () => {
    const binary = Buffer.alloc(134);
    binary.write('<html>');
    binary.writeUInt32LE(1, 80);
    await writeFile(join(source, 'Home/Holder/files/mesh.stl'), binary);
    await writeFile(join(source, 'Home/Holder/files/mesh_backup.stl'), '<html>Archived response</html>');
    expect((await plan()).projects[0].blockers).toEqual([]);
  });

  it.each([
    '\uFEFFDesk by Design by maker_1 on Thingiverse: https://www.thingiverse.com/thing:123\r\n',
    '  .:  :, \r\n,,::::  ``\r\n\r\nhttp://thingiverse.com/thing:123\r\nDesk by maker_1 is licensed under the Creative Commons - Attribution license.\r\n',
  ])('recognizes a Thingiverse export header without attributing linked examples: %s', async header => {
    await writeFile(join(source, 'Home/Holder/README.md'), header +
      '\nRelated:\nOther by someone on Thingiverse: https://thingiverse.com/thing:456\n');
    expect((await plan()).projects[0].evidence).toMatchObject({
      author: [{ name: 'maker_1', path: 'README.md' }],
      source: [{ canonicalUrl: 'https://www.thingiverse.com/thing:123', path: 'README.md' }],
    });
  });

  it.each([
    'Thing by user on Thingiverse: https://thingiverse.com.example.org/thing:123',
    'Thing by user on Thingiverse: https://thingiverse.com/users/user',
    'Related designs:\nhttps://thingiverse.com/thing:123\nThing by user is licensed under the Creative Commons - Attribution license.',
  ])('ignores unrelated or unsupported Thingiverse credits: %s', async text => {
    await writeFile(join(source, 'Home/Holder/README.md'), text);
    expect((await plan()).projects[0].evidence).toMatchObject({ author: [], source: [] });
  });

  it('protects linked CAD dependencies from manual and AI changes', async () => {
    await writeFile(join(source, 'Home/Holder/Assembly.CATProduct'), 'files/Shaft.CATPart');
    await writeFile(join(source, 'Home/Holder/files/Shaft.CATPart'), 'part');
    const session = await plan();
    const project = session.projects[0];
    expect(project.linked).toBe(true);
    expect(project.files.every((file) => file.path === `models/${file.originalPath}`)).toBe(true);
    const paths = project.files.map(({ id, path }) => ({ id, path: path.replace('files/Shaft', 'Shaft') }));
    await expect(service.edit(session.id, session.revision, project.key, project.name, project.category, paths)).rejects.toThrow('Linked resources');
    const { key, name, category } = project;
    expect(() => validateOrganization(JSON.stringify({ projects: [{ key, name, category, paths }] }), [project], false)).toThrow('protected');
    expect((await service.get(session.id)).projects).toEqual(session.projects);
  });

  it('requires operator access and never exposes host paths in session responses', async () => {
    const session = await create();
    for (const route of ['/library/imports', `/library/imports/${session.id}`]) {
      expect((await server.inject({ url: route })).statusCode).toBe(401);
      expect((await server.inject({ url: route, headers: { cookie: requesterCookie } })).statusCode).toBe(403);
    }
    expect((await server.inject({ method: 'POST', url: `/library/imports/${session.id}/plan`, headers: { cookie: requesterCookie }, payload: { expectedRevision: session.revision } })).statusCode).toBe(403);
    expect(JSON.stringify(session)).not.toContain(source);
    expect(JSON.stringify(session)).not.toContain(intake);
    const repeated = await server.inject({ method: 'POST', url: '/library/imports', headers: { cookie }, payload: { id: session.id } });
    expect(repeated.json().id).toBe(session.id);
  });

  it('persists root choices and edits while rejecting overlapping roots and stale revisions', async () => {
    const session = await create();
    for (const roots of [['Home', 'Home/Holder'], ['']]) {
      const invalid = await server.inject({ method: 'POST', url: `/library/imports/${session.id}/selection`, headers: { cookie },
        payload: { expectedRevision: session.revision, roots, layout: 'standardize' } });
      expect(invalid.statusCode).toBe(400);
    }
    const planned = await plan();
    const project = planned.projects[0];
    const edited = await command(planned, 'edit', { key: project.key, name: 'Desk holder', category: 'Home/Desk', paths: [] });
    expect((await service.get(edited.id)).projects[0]).toMatchObject({ name: 'Desk holder', category: 'Home/Desk' });
    const stale = await server.inject({ method: 'POST', url: `/library/imports/${edited.id}/organize`, headers: { cookie }, payload: { expectedRevision: planned.revision } });
    expect(stale.statusCode).toBe(409);
  });

  async function aiService(generate: (profile: unknown, input: { prompt: string }) => Promise<string>, alternateId?: string) {
    await pool.query('DELETE FROM site_ai_settings');
    const ai = createAiSettingsService(pool, { encryptionKey: randomBytes(32), listModels: async () => [{ id: 'test-model', name: 'Test model', vision: false }] });
    const id = randomUUID();
    const update = { kind: 'openai' as const, name: 'Test provider', credential: 'synthetic-key', model: null,
      allowImages: false, supportsImages: false, maxInputChars: 40000, maxOutputTokens: 8000 };
    let state = await ai.save(0, id, update);
    state = await ai.refreshModels(state.revision, id);
    state = await ai.save(state.revision, id, { ...update, credential: undefined, model: 'test-model' });
    state = await ai.setDefault(state.revision, id);
    if (alternateId) {
      const alternate = { ...update, kind: 'copilot' as const, name: 'Alternate Copilot', credential: 'alternate-key' };
      state = await ai.save(state.revision, alternateId, alternate);
      state = await ai.refreshModels(state.revision, alternateId);
      await ai.save(state.revision, alternateId, { ...alternate, credential: undefined, model: 'test-model' });
    }
    return createLegacyImportService(pool, { root: source, importStorage: { intakeRoot: intake, managedRoot: managed }, ai, generate });
  }

  it('compares original and current names, flags protected files and applies only reviewed title cleanup', async () => {
    const folder = 'Home/Desk+Cable+Tray';
    await mkdir(join(source, folder));
    await writeFile(join(source, folder, 'Clip+Base+Left.stl'), 'private bytes');
    await writeFile(join(source, folder, 'Clip_backup.zip'), 'private bytes');
    const selected = await command(await create(), 'selection', { roots: [folder], layout: 'standardize' });
    const planned = await command(selected, 'plan');
    const project = planned.projects[0];
    expect(project.name).toBe('Desk Cable Tray');
    const edited = await command(planned, 'edit', { key: project.key, name: 'Desk Cable Tray (+Video)', category: 'Home', paths: [] });
    const ai = await aiService(async (_profile, { prompt }) => {
      const { projects: [input] } = JSON.parse(prompt);
      expect(input).toMatchObject({ sourcePath: folder, name: 'Desk Cable Tray (+Video)', files: expect.arrayContaining([
        expect.objectContaining({ originalPath: 'Clip+Base+Left.stl', path: 'models/Clip Base Left.stl' }),
        expect.objectContaining({ originalPath: 'Clip_backup.zip', locked: true }),
      ]) });
      expect(prompt).not.toContain('private bytes');
      expect(prompt).not.toContain(source);
      return JSON.stringify({ projects: [{ key: project.key, name: 'Desk Cable Tray (+ Video)', category: 'Home', englishTitle: null,
        paths: project.files.map(({ id, path }) => ({ id, path: path.replace('Clip Base Left', 'Clip-Base-Left') })) }] });
    });
    try {
      const requestId = randomUUID();
      const proposed = await ai.suggest(edited.id, edited.revision, requestId, []);
      expect(proposed.aiProposal).toMatchObject({ status: 'ready', projects: [{ name: 'Desk Cable Tray (+ Video)' }] });
      expect(proposed.projects).toEqual(edited.projects);
      const applied = await command(proposed, 'ai/apply', { requestId, selection: { metadataKeys: [project.key], fileIds: [] } });
      expect(applied.projects[0]).toMatchObject({ name: 'Desk Cable Tray (+ Video)', files: project.files, sourcePath: folder });
      expect(await readdir(managed)).toEqual([]);
    } finally { await pool.query('DELETE FROM site_ai_settings'); }
  });

  it('routes a proposal to the chosen profile without changing the site default or repeating inference', async () => {
    const generate = vi.fn(async (_profile: unknown, input: { prompt: string }) => {
      const inventory = JSON.parse(input.prompt);
      return JSON.stringify({ projects: inventory.projects.map((project: LegacyImportSession['projects'][number]) => ({ key: project.key, name: project.name, englishTitle: null, category: project.category, paths: project.files.map(({ id, path }) => ({ id, path })) })) });
    });
    const alternateId = randomUUID();
    const ai = await aiService(generate, alternateId);
    const original = await plan();
    await expect(ai.suggest(original.id, original.revision, randomUUID(), [], randomUUID())).rejects.toThrow();
    expect(generate).not.toHaveBeenCalled();
    const requestId = randomUUID();
    const proposed = await ai.suggest(original.id, original.revision, requestId, [], alternateId);
    expect(proposed.aiProposal).toMatchObject({ status: 'ready', provider: 'Alternate Copilot' });
    expect(generate.mock.calls[0][0]).toMatchObject({ id: alternateId, kind: 'copilot', credential: 'alternate-key', model: 'test-model' });
    await ai.suggest(original.id, original.revision, requestId, []);
    expect(generate).toHaveBeenCalledTimes(1);
    const settings = createAiSettingsService(pool, { encryptionKey: randomBytes(32), listModels: async () => [] });
    expect((await settings.get()).defaultProviderId).not.toBe(alternateId);
    await pool.query('DELETE FROM site_ai_settings');
  });

  it('persists a proposal without changing the plan, charges once per request ID and applies only explicitly', async () => {
    const generate = vi.fn(async (_profile: unknown, input: { prompt: string }) => {
      const inventory = JSON.parse(input.prompt);
      return JSON.stringify({ projects: inventory.projects.map((project: LegacyImportSession['projects'][number]) => ({ key: project.key, name: project.name, englishTitle: 'AI desk holder', category: 'Home/Desk', paths: project.files.map(({ id, path }) => ({ id, path })) })) });
    });
    const ai = await aiService(generate);
    const original = await plan();
    const requestId = randomUUID();
    const proposed = await ai.suggest(original.id, original.revision, requestId, []);
    expect(proposed.projects).toEqual(original.projects);
    expect(proposed.aiProposal?.status).toBe('ready');
    expect((await ai.suggest(original.id, original.revision, requestId, [])).revision).toBe(proposed.revision);
    expect(generate).toHaveBeenCalledTimes(1);
    const applied = await ai.applySuggestion(proposed.id, proposed.revision, requestId);
    expect(applied.projects[0].name).toBe(original.projects[0].name);
    expect(applied.projects[0].englishTitle).toBeUndefined();
    expect(applied.aiProposal?.status).toBe('applied');
    expect(await readdir(intake)).toEqual([]);
    expect(await readFile(join(source, 'Home/Holder/README.md'), 'utf8')).toBe('Instructions');
    await pool.query('DELETE FROM site_ai_settings');
  });

  it('retains manual filing after a bad AI move and applies only selected corrections from a new request', async () => {
    const planned = await plan();
    const { key, name, category, files } = planned.projects[0];
    const model = files.find(file => file.path.endsWith('.stl'))!;
    const edited = await command(planned, 'edit', { key, name, category, paths: [{ id: model.id, path: 'Custom/Part_02.stl' }] });
    let folder = 'invented';
    const generate = vi.fn(async (_profile: unknown, { prompt }: { prompt: string }) => {
      const { projects: [project] } = JSON.parse(prompt);
      return JSON.stringify({ projects: [{ key: project.key, name: project.name, englishTitle: 'English alias', category: 'AI category',
        paths: project.files.map(({ id, path }: { id: string; path: string }) => ({ id, path: id === model.id ? `${folder}/Part_02.stl` : path.toLowerCase() })) }] });
    });
    const ai = await aiService(generate);
    try {
      const badId = randomUUID();
      const failed = await ai.suggest(edited.id, edited.revision, badId, []);
      expect(failed.aiProposal).toMatchObject({ status: 'failed', error: expect.stringMatching(/Custom\/Part_02\.stl.*models\//), projects: [] });
      expect((await restart().get(edited.id)).projects).toEqual(edited.projects);
      await expect(ai.applySuggestion(edited.id, failed.revision, badId)).rejects.toThrow('ready');
      await ai.suggest(edited.id, edited.revision, badId, []);
      expect(generate).toHaveBeenCalledTimes(1);

      folder = 'models';
      const requestId = randomUUID();
      const proposed = await ai.suggest(edited.id, failed.revision, requestId, []);
      expect(proposed.aiProposal?.status).toBe('ready');
      expect(proposed.projects).toEqual(edited.projects);
      await expect(ai.applySuggestion(edited.id, proposed.revision, requestId, { fileIds: [randomUUID()], metadataKeys: [] })).rejects.toThrow('Choose only');
      const applied = await command(proposed, 'ai/apply', { requestId, selection: { fileIds: [model.id], metadataKeys: [] } });
      expect(applied.projects[0]).toEqual({ ...edited.projects[0], files: edited.projects[0].files.map(file =>
        file.id === model.id ? { ...file, path: 'models/Part_02.stl' } : file) });
      expect(applied.aiProposal?.status).toBe('applied');
      expect(await readdir(intake)).toEqual([]);
      expect(await readdir(managed)).toEqual([]);
    } finally { await pool.query('DELETE FROM site_ai_settings'); }
  });

  it('allows selective apply from a saved pre-check proposal without reclassifying its other destinations', async () => {
    const planned = await plan();
    const { key, name, category, files } = planned.projects[0];
    const requestId = randomUUID();
    const saved = { requestId, status: 'ready', provider: 'Fixture', model: 'legacy', createdAt: planned.createdAt, imageCount: 0, error: null,
      projects: [{ key, name, category, englishTitle: null, paths: files.map(({ id, path }) => ({ id, path: `old/${path}` })) }] };
    await pool.query(`UPDATE legacy_import_sessions SET snapshot=jsonb_set(snapshot, '{session,aiProposal}', $2) WHERE id=$1`,
      [planned.id, JSON.stringify(saved)]);
    const applied = await restart().applySuggestion(planned.id, planned.revision, requestId, { fileIds: [files[0].id], metadataKeys: [] });
    expect(applied.projects[0].files).toEqual([{ ...files[0], path: `old/${files[0].path}` }, ...files.slice(1)]);
    expect(await readdir(intake)).toEqual([]);
  });

  it('rejects conflicting mixed destinations atomically but accepts the complete AI rename set', async () => {
    await mkdir(join(source, 'Home/Holder/variant'));
    await writeFile(join(source, 'Home/Holder/variant/Part_02.stl'), 'second synthetic mesh');
    const ai = await aiService(async (_profile, input) => {
      const inventory = JSON.parse(input.prompt);
      return JSON.stringify({ projects: inventory.projects.map((project: LegacyImportSession['projects'][number]) => {
        const models = project.files.filter((file) => file.path.endsWith('.stl'));
        return { key: project.key, name: project.name, englishTitle: 'AI title', category: project.category, paths: project.files.map(({ id, path }) => ({ id, path: id === models[0].id ? models[1].path : id === models[1].id ? models[0].path : path })) };
      }) });
    });
    const original = await plan();
    const requestId = randomUUID();
    const proposed = await ai.suggest(original.id, original.revision, requestId, []);
    const fileIds = original.projects[0].files.filter((file) => file.path.endsWith('.stl')).map((file) => file.id);
    await expect(ai.applySuggestion(proposed.id, proposed.revision, requestId, { fileIds: [fileIds[0]], metadataKeys: [] })).rejects.toThrow('conflicts');
    const unchanged = await ai.get(original.id);
    expect(unchanged.projects).toEqual(original.projects);
    expect(unchanged.aiProposal?.status).toBe('ready');
    const response = await server.inject({ method: 'POST', url: `/library/imports/${original.id}/ai/apply`, headers: { cookie }, payload: {
      expectedRevision: proposed.revision, requestId, selection: { fileIds, metadataKeys: [original.projects[0].key] },
    } });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json<LegacyImportSession>().projects[0]).toMatchObject({ name: original.projects[0].name, englishTitle: 'AI title' });
    expect(response.json<LegacyImportSession>().aiProposal?.status).toBe('applied');
    await pool.query('DELETE FROM site_ai_settings');
  });

  it('retains the deterministic plan on invalid AI output and never automatically retries failed calls', async () => {
    const generate = vi.fn(async () => '{"projects":[]}');
    const ai = await aiService(generate);
    const original = await plan();
    const requestId = randomUUID();
    const failed = await ai.suggest(original.id, original.revision, requestId, []);
    expect(failed.aiProposal?.status).toBe('failed');
    expect(failed.projects).toEqual(original.projects);
    await ai.suggest(original.id, original.revision, requestId, []);
    expect(generate).toHaveBeenCalledTimes(1);
    await expect(ai.applySuggestion(original.id, failed.revision, requestId)).rejects.toThrow('ready');
    await pool.query('DELETE FROM site_ai_settings');
  });

  it('protects AI administration, generation and preview endpoints with operator access', async () => {
    const session = await plan();
    const routes = [
      { method: 'GET' as const, url: '/admin/ai' },
      { method: 'POST' as const, url: `/library/imports/${session.id}/ai`, payload: { expectedRevision: session.revision, requestId: randomUUID(), images: [] } },
      { method: 'GET' as const, url: `/library/imports/${session.id}/files/${session.projects[0].files[0].id}/geometry` },
    ];
    for (const route of routes) {
      expect((await server.inject(route)).statusCode).toBe(401);
      expect((await server.inject({ ...route, headers: { cookie: requesterCookie } })).statusCode).toBe(403);
    }
  });

  it('serves the selected import as packed geometry and rechecks it before every render', async () => {
    const path = join(source, 'Home/Holder/files/Part_02.STL');
    await writeFile(path, 'solid lamp\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 2 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid lamp');
    const session = await plan();
    const file = session.projects[0].files.find(item => item.originalPath.endsWith('.STL'))!;
    const url = `/library/imports/${session.id}/files/${file.id}/geometry`;
    const headers = { cookie, accept: 'application/vnd.print-pantry.mesh', 'accept-encoding': 'gzip' };
    const result = await server.inject({ url, headers });
    expect(result.headers['x-mesh-sampled']).toBe('0');
    expect(gunzipSync(result.rawPayload).readDoubleLE(24)).toBe(2);
    await writeFile(path, 'changed');
    expect((await server.inject({ url, headers })).statusCode).toBe(409);
  });

  it('creates verified recovery and organized copies and resumes from a new service instance without publishing', async () => {
    let session = await command(await plan(), 'organize');
    expect(session.state).toBe('organizing');
    const resumed = createLegacyImportService(pool, { root: source, importStorage: { intakeRoot: intake, managedRoot: managed } });
    await resumed.tick();
    session = await resumed.get(session.id);
    expect(session.state).toBe('organized');
    const project = session.projects[0];
    const base = join(intake, 'legacy-imports', session.id);
    const model = project.files.find((file) => file.originalPath.endsWith('.STL'))!;
    expect(await readFile(join(base, 'organized', project.key, model.path), 'utf8')).toBe('synthetic mesh');
    expect(await readFile(join(base, 'originals', project.key, model.id), 'utf8')).toBe('synthetic mesh');
    const recovery = JSON.parse(await readFile(join(base, 'recovery', `${project.key}.json`), 'utf8'));
    expect(recovery.project.directories).toContain('empty');
    expect(recovery.project.files.every((file: { hash: string }) => /^[a-f0-9]{64}$/.test(file.hash))).toBe(true);
    expect(await readFile(join(source, 'Home/Holder/files/Part_02.STL'), 'utf8')).toBe('synthetic mesh');
    expect(await readdir(managed)).toEqual([]);
    expect((await service.list()).sessions.some((item) => item.id === session.id && item.state === 'organized')).toBe(true);
  });

  it('preserves deep files and empty directories through preparation retry, worker restart and verified publication', async () => {
    const folder = `Deep-${randomUUID()}`;
    const deep = 'a/b/c/d/e/f/g/h/i/part.stl';
    const parent = `a/b/c/d/e/f/g/${Array(4).fill('x'.repeat(168)).join('/')}`;
    const longest = `${parent}/second.stl`; // 12 components, 700 characters
    const empty = `${parent}/empty`;
    await mkdir(join(source, folder, dirname(deep)), { recursive: true });
    await mkdir(join(source, folder, empty), { recursive: true });
    await writeFile(join(source, folder, deep), 'deep mesh');
    await writeFile(join(source, folder, longest), 'long mesh');
    let session = await command(await create(), 'selection', { roots: [folder], layout: 'preserve' });
    session = await command(session, 'plan');
    const project = session.projects[0];
    expect(project.blockers).toEqual([]);
    const base = join(intake, 'legacy-imports', session.id);
    const staged = join(base, 'organized', project.key);
    await command(session, 'organize');
    await mkdir(staged, { recursive: true });
    const outside = await fixture({});
    await symlink(outside, join(staged, 'a'));
    await service.tick();
    session = await service.get(session.id);
    expect(session.state).toBe('failed');
    expect(await readdir(outside)).toEqual([]);
    const recovery = await readFile(join(base, 'recovery', `${project.key}.json`));
    await rm(join(staged, 'a'));
    await command(session, 'organize');
    const resumed = restart();
    await resumed.tick();
    session = await resumed.get(session.id);
    expect(session.state, session.lastError ?? '').toBe('organized');
    expect(await readFile(join(base, 'recovery', `${project.key}.json`))).toEqual(recovery);
    expect(await readdir(join(staged, empty))).toEqual([]);
    expect(await readFile(join(staged, deep), 'utf8')).toBe('deep mesh');
    expect(await readFile(join(staged, longest), 'utf8')).toBe('long mesh');

    await command(session, 'publish');
    const publisher = restart();
    await publisher.tick();
    session = await publisher.get(session.id);
    expect(session.publication?.state, session.publication?.error ?? '').toBe('published');
    const { managedPath, projectId } = session.publication!.projects[0];
    try {
      expect(await readdir(join(managed, managedPath, empty))).toEqual([]);
      expect(await readFile(join(managed, managedPath, deep), 'utf8')).toBe('deep mesh');
      expect(await readFile(join(managed, managedPath, longest), 'utf8')).toBe('long mesh');
      expect((await restart().reconciliation(session.id)).projects).toMatchObject([{ projectId, verified: true }]);
    } finally {
      await pool.query('UPDATE assets SET current_version_id=NULL WHERE project_id=$1', [projectId]);
      await pool.query('DELETE FROM asset_versions WHERE asset_id IN (SELECT id FROM assets WHERE project_id=$1)', [projectId]);
      await pool.query('DELETE FROM assets WHERE project_id=$1', [projectId]);
      await pool.query('DELETE FROM projects WHERE id=$1', [projectId]);
    }
  });

  it('blocks changed sources before copying and retains a retryable failure after a mount changes', async () => {
    const planned = await plan();
    await writeFile(join(source, 'Home/Holder/files/Part_02.STL'), 'changed mesh bytes');
    const response = await server.inject({ method: 'POST', url: `/library/imports/${planned.id}/organize`, headers: { cookie }, payload: { expectedRevision: planned.revision } });
    expect(response.statusCode).toBe(409);
    expect(await readdir(intake)).toEqual([]);
    const queued = await command(await plan(), 'organize');
    const different = await fixture({});
    await createLegacyImportService(pool, { root: different, importStorage: { intakeRoot: intake, managedRoot: managed } }).tick();
    const failed = await service.get(queued.id);
    expect(failed.state).toBe('failed');
    expect(failed.lastError).toContain('configuration changed');
  });

  it('does not overwrite a foreign recovery file and can retry when the obstruction is removed', async () => {
    let session = await command(await plan(), 'organize');
    const project = session.projects[0];
    const file = project.files[0];
    const blocked = join(intake, 'legacy-imports', session.id, 'originals', project.key, file.id);
    await mkdir(dirname(blocked), { recursive: true });
    await writeFile(blocked, 'foreign bytes');
    await service.tick();
    session = await service.get(session.id);
    expect(session.state).toBe('failed');
    expect(await readFile(blocked, 'utf8')).toBe('foreign bytes');
    await rm(blocked);
    session = await command(session, 'organize');
    await service.tick();
    expect((await service.get(session.id)).state).toBe('organized');
  });

  it('resumes prepare after ENOSPC leaves a durable partial organized copy', async () => {
    const queued = await command(await plan(), 'organize');
    const project = queued.projects[0];
    const directory = join(intake, 'legacy-imports', queued.id, 'organized', project.key);
    const { link } = await vi.importActual<typeof fs>('node:fs/promises');
    const fault = vi.spyOn(fs, 'link').mockImplementation(async (from, to) => {
      if (to === join(directory, project.files[1].path)) throw Object.assign(new Error('synthetic disk full'), { code: 'ENOSPC' });
      return link(from, to);
    });
    try { await service.tick(); } finally { fault.mockRestore(); }
    const resumed = restart();
    const failed = await resumed.get(queued.id);
    expect(failed).toMatchObject({ state: 'failed', lastError: expect.stringContaining('full or over quota') });
    const first = join(directory, project.files[0].path);
    const { ino } = await fs.stat(first);
    await expect(fs.stat(join(directory, project.files[1].path))).rejects.toMatchObject({ code: 'ENOENT' });
    await resumed.organize(failed.id, failed.revision);
    await resumed.tick();
    expect((await resumed.get(failed.id)).state).toBe('organized');
    expect((await fs.stat(first)).ino).toBe(ino);
    expect(await readFile(join(directory, project.files[1].path), 'utf8'))
      .toBe(await readFile(join(source, project.sourcePath, project.files[1].originalPath), 'utf8'));
  });

  it('does not recreate a disconnected root and rejects a replacement at the same path', async () => {
    const queued = await command(await plan(), 'organize');
    const holder = await fixture({});
    const approved = join(holder, 'approved');
    await rename(intake, approved);
    await restart().tick();
    const failed = await service.get(queued.id);
    expect(failed).toMatchObject({ state: 'failed', lastError: expect.stringContaining('Restore the approved mounts') });
    await expect(fs.lstat(intake)).rejects.toMatchObject({ code: 'ENOENT' });
    await mkdir(intake);
    await expect(restart().organize(failed.id, failed.revision)).rejects.toThrow('mount was replaced');
    expect(await readdir(intake)).toEqual([]);
    await fs.rmdir(intake);
    await rename(approved, intake);
    const resumed = restart();
    await resumed.organize(failed.id, failed.revision);
    await resumed.tick();
    expect((await resumed.get(failed.id)).state).toBe('organized');
  });

  it('keeps the 3MF cover for both access levels when a published STL exceeds preview limits', async () => {
    const plate = await sharp({ create: { width: 800, height: 480, channels: 3, background: '#886633' } }).jpeg().toBuffer();
    await rm(join(source, 'Home/Holder/files/Part_02.STL'));
    await writeFile(join(source, 'Home/Holder/files/plate.3mf'), fixtureZip([
      { name: '[Content_Types].xml', bytes: Buffer.from('<Types/>') },
      { name: '3D/3dmodel.model', bytes: Buffer.from('<model/>') },
      { name: 'Metadata/plate_1.jpg', bytes: plate },
    ]));
    let session = await command(await plan(), 'organize');
    await service.tick();
    session = await command(await service.get(session.id), 'publish');
    await service.tick();
    const { projectId } = (await service.get(session.id)).publication!.projects[0];
    const base = `/catalog/projects/${projectId}`;
    const cover = (cookie: string) => server.inject({ url: `${base}/preview`, headers: { cookie } });
    try {
      const operator = await cover(cookie), restricted = await cover(requesterCookie);
      expect(operator.rawPayload).toEqual(plate);
      expect(restricted.headers['content-type']).toBe('image/png');
      const count = 250_001;
      const bytes = Buffer.alloc(84 + 50 * count);
      bytes.writeUInt32LE(count, 80);
      const uploaded = await server.inject({ method: 'POST', url: `${base}/edits?name=large.stl&uploadKey=${randomUUID()}&expectedRevision=0`,
        headers: { cookie, 'content-type': 'application/octet-stream' }, payload: bytes });
      expect(uploaded.statusCode, uploaded.body).toBe(200);
      const published = await server.inject({ method: 'POST', url: `${base}/edits/${uploaded.json().edits[0].id}/publish`,
        headers: { cookie }, payload: { expectedRevision: 1 } });
      expect(published.statusCode, published.body).toBe(200);
      expect((await cover(cookie)).rawPayload.equals(operator.rawPayload)).toBe(true);
      expect((await cover(requesterCookie)).rawPayload.equals(restricted.rawPayload)).toBe(true);
      const detail = await server.inject({ url: base, headers: { cookie } });
      const file = detail.json().project.files.find((file: { extension: string }) => file.extension === '.stl');
      expect(file).toMatchObject({ available: true, previewUrl: null, geometryUrl: null });
      const download = await server.inject({ url: file.downloadUrl.slice(4), headers: { cookie } });
      expect(download.rawPayload.equals(bytes)).toBe(true);
    } finally {
      await pool.query('DELETE FROM project_edits WHERE project_id=$1', [projectId]);
      await pool.query('UPDATE assets SET current_version_id=NULL WHERE project_id=$1', [projectId]);
      await pool.query('DELETE FROM asset_versions WHERE asset_id IN (SELECT id FROM assets WHERE project_id=$1)', [projectId]);
      await pool.query('DELETE FROM assets WHERE project_id=$1', [projectId]);
      await pool.query('DELETE FROM projects WHERE id=$1', [projectId]);
    }
  }, 30000);

  it('blocks rollback of both projects for a customized print on the second, even after cancellation, and verifies its STL', async () => {
    await mkdir(join(source, 'First'));
    await writeFile(join(source, 'First/part.stl'), 'synthetic mesh');
    await writeFile(join(source, 'Home/Holder/main.scad'), 'include <parts.scad>\nwidth=10; // [5:20]\nblock(width);');
    await writeFile(join(source, 'Home/Holder/parts.scad'), 'module block(w) { cube([w,8,3]); }');
    const selected = await command(await create(), 'selection', { roots: ['First', 'Home/Holder'], layout: 'standardize' });
    let session = await command(await command(selected, 'plan'), 'organize');
    await service.tick();
    await service.tick();
    session = await command(await service.get(session.id), 'publish');
    await service.tick();
    await service.tick();
    session = await service.get(session.id);
    const ids = session.publication!.projects.map(project => project.projectId);
    const projectId = ids[1];
    const url = `/projects/${projectId}/customizers`;
    const catalog = async () => (await server.inject({ url, headers: { cookie } })).json();
    const verify = async () => (await restart().reconciliation(session.id)).projects.map(project => project.verified);
    const blocked = async () => {
      const result = await server.inject({ method: 'POST', url: `/library/imports/${session.id}/rollback`, headers: { cookie },
        payload: { expectedRevision: session.revision } });
      expect(result.statusCode, result.body).toBe(409);
      expect(result.json().error).toContain(`Project ${projectId} has a customized print request`);
      await service.tick();
      expect(await service.get(session.id)).toMatchObject({ revision: session.revision, publication: session.publication });
      expect((await pool.query("SELECT id FROM projects WHERE id=ANY($1::bigint[]) AND storage_kind='managed'", [ids])).rowCount).toBe(2);
    };
    try {
      expect(session.publication).toMatchObject({ state: 'published', projects: [{ sourcePath: 'First' }, { sourcePath: 'Home/Holder' }] });
      const data = await catalog();
      const { id } = data.generators.find((g: { name: string }) => g.name === 'main');
      const save = await server.inject({ method: 'PUT', url, headers: { cookie }, payload: {
        id, revision: data.revision, name: 'Block', enabled: true, exposed: ['width'], presets: [],
      } });
      expect(save.statusCode, save.body).toBe(200);
      const preview = await server.inject({ method: 'POST', url: `${url}/preview`, headers: { cookie: requesterCookie },
        payload: { revision: (await catalog()).revision, generatorId: id, values: { width: 15 } } });
      expect(preview.statusCode, preview.body).toBe(200);
      const previewId = preview.json().id;
      const submitted = await server.inject({ method: 'POST', url: '/requests', headers: { cookie: requesterCookie },
        payload: { projectId, previewId, quantity: 1, submissionKey: randomUUID() } });
      expect(submitted.statusCode, submitted.body).toBe(201);
      expect(await verify()).toEqual([true, true]);
      await blocked();
      const canceled = await server.inject({ method: 'PATCH', url: `/requests/${submitted.json().request.id}`,
        headers: { cookie: requesterCookie }, payload: { action: 'cancel' } });
      expect(canceled.statusCode, canceled.body).toBe(200);
      expect(canceled.json().request.status).toBe('canceled');
      await blocked();
      expect(await verify()).toEqual([true, true]);
      await writeFile(join(managed, 'generated', projectId, previewId, 'custom.stl'), 'damaged');
      expect(await verify()).toEqual([true, false]);
    } finally {
      await pool.query('DELETE FROM print_request_history WHERE request_id IN (SELECT id FROM print_requests WHERE project_id=$1)', [projectId]);
      await pool.query('DELETE FROM print_request_files WHERE request_id IN (SELECT id FROM print_requests WHERE project_id=$1)', [projectId]);
      await pool.query('DELETE FROM print_requests WHERE project_id=$1', [projectId]);
      await pool.query('DELETE FROM import_submissions WHERE project_id=$1', [projectId]);
      await pool.query('UPDATE assets SET current_version_id=NULL WHERE project_id=ANY($1::bigint[])', [ids]);
      await pool.query('DELETE FROM asset_versions WHERE asset_id IN (SELECT id FROM assets WHERE project_id=ANY($1::bigint[]))', [ids]);
      await pool.query('DELETE FROM assets WHERE project_id=ANY($1::bigint[])', [ids]);
      await pool.query('DELETE FROM projects WHERE id=ANY($1::bigint[])', [ids]);
    }
  }, 45000);

  it('verifies authorized variants separately from the original linked tree and blocks unsafe rollback', async () => {
    await writeFile(join(source, 'Home/Holder/model.obj'), 'mtllib material.mtl');
    await writeFile(join(source, 'Home/Holder/material.mtl'), 'newmtl fixture');
    let session = await command(await plan(), 'organize');
    await service.tick();
    session = await command(await service.get(session.id), 'publish');
    await service.tick();
    session = await service.get(session.id);
    const { managedPath, projectId } = session.publication!.projects[0];
    const directory = join(managed, managedPath);
    const verify = async () => (await restart().reconciliation(session.id)).projects[0].verified;
    try {
      const manifest = await readFile(join(directory, 'project.json'));
      const base = `/catalog/projects/${projectId}/edits`;
      const bytes = Buffer.alloc(134);
      bytes.writeUInt32LE(1, 80);
      const uploaded = await server.inject({ method: 'POST', url: `${base}?name=part.stl&uploadKey=${randomUUID()}&expectedRevision=0`,
        headers: { cookie, 'content-type': 'application/octet-stream' }, payload: bytes });
      expect(uploaded.statusCode, uploaded.body).toBe(200);
      const edit = uploaded.json().edits[0];
      expect(await verify()).toBe(true);
      await expect(service.rollback(session.id, session.revision)).rejects.toThrow('private drafts');
      const published = await server.inject({ method: 'POST', url: `${base}/${edit.id}/publish`, headers: { cookie }, payload: { expectedRevision: 1 } });
      expect(published.statusCode, published.body).toBe(200);
      expect(await verify()).toBe(true);
      expect(await readFile(join(directory, 'project.json'))).toEqual(manifest);
      expect(await readFile(join(directory, 'models/model.obj'), 'utf8')).toBe('mtllib material.mtl');
      expect(await readFile(join(directory, 'models/material.mtl'), 'utf8')).toBe('newmtl fixture');
      await expect(service.rollback(session.id, session.revision)).rejects.toThrow('published edits');
      await writeFile(join(directory, 'unexpected.stl'), bytes);
      expect(await verify()).toBe(false);
      await rm(join(directory, 'unexpected.stl'));
      expect(await verify()).toBe(true);
      const unapproved = join(managed, 'project-edits', projectId, edit.id, 'unapproved.stl');
      await writeFile(unapproved, bytes);
      expect(await verify()).toBe(false);
      await rm(unapproved);
      const variant = join(managed, 'project-edits', projectId, edit.id, edit.publishedName);
      const indexed = Math.trunc((await fs.stat(variant)).mtimeMs);
      const exact = () => server.inject({ url: published.json().edits[0].downloadUrl.slice(4), headers: { cookie } });
      await fs.utimes(variant, new Date(indexed + 5000), new Date(indexed + 5000));
      expect((await exact()).statusCode).toBe(409);
      expect(await verify()).toBe(false);
      await fs.utimes(variant, new Date(indexed + 1), new Date(indexed + 1));
      expect((await exact()).statusCode).toBe(200);
      expect(await verify()).toBe(true);
      await writeFile(variant, Buffer.alloc(bytes.length));
      await fs.utimes(variant, new Date(indexed), new Date(indexed));
      expect(await verify()).toBe(false);
    } finally {
      await pool.query('DELETE FROM project_edits WHERE project_id=$1', [projectId]);
      await pool.query('UPDATE assets SET current_version_id=NULL WHERE project_id=$1', [projectId]);
      await pool.query('DELETE FROM asset_versions WHERE asset_id IN (SELECT id FROM assets WHERE project_id=$1)', [projectId]);
      await pool.query('DELETE FROM assets WHERE project_id=$1', [projectId]);
      await pool.query('DELETE FROM projects WHERE id=$1', [projectId]);
    }
  });

  it('publishes indexed and unindexed folders with true paths, verifies after a rescan, and rolls both back', async () => {
    const suffix = randomUUID().slice(0, 8);
    await rm(join(source, 'Home/Holder'), { recursive: true });
    const indexedPath = `Workshop-${suffix}/Holder`;
    const newPath = `Unindexed-${suffix}`;
    const indexer = createLibraryIndexer({ db: createDatabase(pool), root: source });
    await mkdir(join(source, indexedPath, 'files'), { recursive: true });
    await writeFile(join(source, indexedPath, 'files/Body-v2.STL'), 'indexed mesh');
    await writeFile(join(source, indexedPath, 'files/body_v2.step'), 'indexed source');
    await writeFile(join(source, indexedPath, 'README.txt'), 'Holder by fixture_maker on Thingiverse: http://thingiverse.com/thing:123\n');
    await writeFile(join(source, indexedPath, 'Thumbs.db'), 'previously indexed system metadata');
    expect((await indexer.rescan()).status).toBe('succeeded');
    const indexedId = (await pool.query<{ id: string }>('SELECT id FROM projects WHERE relative_path=$1', [indexedPath])).rows[0].id;
    const identity = async (id: string) => (await pool.query('SELECT id,current_version_id FROM assets WHERE project_id=$1 ORDER BY id', [id])).rows;
    const indexedAssets = await identity(indexedId);
    await pool.query('UPDATE projects SET english_title=$2 WHERE id=$1', [indexedId, 'Previous holder']);
    await mkdir(join(source, newPath, 'parts'), { recursive: true });
    await writeFile(join(source, newPath, 'parts/model.OBJ'), 'mtllib model.mtl');
    await writeFile(join(source, newPath, 'parts/model.mtl'), 'newmtl test');
    await writeFile(join(source, newPath, 'README.md'), 'Author: Synthetic Maker\nSource: https://example.org/model\nPrint only model.obj; 2 copies\n');
    await writeFile(join(source, newPath, 'parts/README.txt'), 'Possibly use whatever file fits.\nPrint only alternate.stl; 1 copy\n');
    const ids = [indexedId];
    try {
      let session = await command(await create(), 'selection', { roots: [indexedPath, newPath], layout: 'standardize' });
      session = await command(session, 'plan');
      expect(session.projects[1].evidence).toMatchObject({ author: [{ name: 'Synthetic Maker', path: 'README.md' }],
        source: [{ url: 'https://example.org/model', path: 'README.md' }] });
      expect(session.projects[0].evidence?.printGuidance).toEqual([]);
      expect(session.projects[1].evidence?.printGuidance).toEqual(expect.arrayContaining([
        { path: 'README.md', text: 'Print only model.obj; 2 copies' },
        { path: 'parts/README.txt', text: 'Print only alternate.stl; 1 copy' },
      ]));
      expect(session.projects[1].evidence?.printGuidance).toHaveLength(2);
      const holder = session.projects[0];
      expect(holder.englishTitle).toBe('Previous holder');
      session = await command(session, 'edit', { key: holder.key, name: holder.name, category: holder.category, paths: [], englishTitle: 'Reviewed holder' });
      session = await command(session, 'organize');
      await writeFile(join(source, 'Unselected.txt'), 'Unselected change');
      await service.tick();
      await service.tick();
      session = await command(await service.get(session.id), 'publish');
      expect(session.publication?.state).toBe('publishing');
      await service.tick();
      const progress = await server.inject({ url: `/library/imports/${session.id}/progress`, headers: { cookie } });
      expect(progress.json()).toMatchObject({ prepared: 2, total: 2, published: 1, publicationState: 'publishing' });
      expect(progress.json()).not.toHaveProperty('tree');
      const enqueue = vi.fn();
      const resumed = createLegacyImportService(pool, {
        root: source, importStorage: { intakeRoot: intake, managedRoot: managed }, previews: { enqueue },
      });
      await resumed.tick();
      session = await resumed.get(session.id);
      expect(session.publication?.state).toBe('published');
      const [existing, added] = session.publication!.projects;
      expect(enqueue).toHaveBeenCalledExactlyOnceWith(added.projectId);
      ids.push(added.projectId);
      expect(existing.projectId).toBe(indexedId);
      expect(existing.managedPath).toBe(`projects/${indexedId}-holder`);
      expect(await identity(indexedId)).toEqual(indexedAssets);
      const addedAssets = await identity(added.projectId);
      await pool.query(`UPDATE projects SET review_title='Catalog-only label' WHERE id=$1`, [added.projectId]);
      await pool.query(`UPDATE asset_versions SET display_name='Catalog-only label.obj' WHERE id IN
        (SELECT current_version_id FROM assets WHERE project_id=$1 AND extension='.obj')`, [added.projectId]);
      const detail = await server.inject({ url: `/catalog/projects/${indexedId}`, headers: { cookie: requesterCookie } });
      expect(detail.statusCode, detail.body).toBe(200);
      expect(detail.json().project).toMatchObject({ originalName: 'Holder', name: 'Reviewed holder',
        designer: 'fixture_maker', sourceUrl: 'https://www.thingiverse.com/thing:123' });
      expect(detail.json().project.files.map((file: { name: string }) => file.name).sort()).toEqual(['README.txt', 'Thumbs.db', 'body v2.step', 'body v2.stl']);
      const mesh = detail.json().project.files.find((file: { name: string }) => file.name === 'body v2.stl');
      const downloadUrl = `/catalog/assets/${mesh.id}/download?versionId=${mesh.versionId}`;
      const denied = await server.inject({ url: downloadUrl, headers: { cookie: requesterCookie } });
      expect(denied.statusCode, denied.body).toBe(403);
      expect(denied.json()).toMatchObject({ error: 'Trusted source file access required' });
      const download = await server.inject({ url: downloadUrl, headers: { cookie } });
      expect(download.statusCode, download.body).toBe(200);
      expect(download.rawPayload).toEqual(Buffer.from('indexed mesh'));
      expect(download.headers['content-disposition']).toBe(`attachment; filename="body v2.stl"; filename*=UTF-8''body%20v2.stl`);
      expect(await readFile(join(managed, added.managedPath, 'models/parts/model.mtl'), 'utf8')).toBe('newmtl test');
      expect((await resumed.reconciliation(session.id)).projects.every((project) => project.verified)).toBe(true);
      await indexer.rescan();
      expect((await pool.query('SELECT id FROM projects WHERE storage_kind=$1 AND relative_path=ANY($2)', ['legacy', [indexedPath, newPath]])).rowCount).toBe(0);
      const repeat = await command(session, 'publish');
      expect(repeat.revision).toBe(session.revision);
      let duplicate = await command(await create(), 'selection', { roots: [newPath], layout: 'preserve' });
      duplicate = await command(await command(duplicate, 'plan'), 'organize');
      await resumed.tick();
      duplicate = await resumed.get(duplicate.id);
      await expect(resumed.publish(duplicate.id, duplicate.revision)).rejects.toThrow('already overlaps');
      session = await command(session, 'rollback');
      await resumed.tick();
      await resumed.tick();
      session = await resumed.get(session.id);
      expect(session.publication?.state).toBe('rolled_back');
      expect((await pool.query('SELECT english_title FROM projects WHERE id=$1', [indexedId])).rows[0].english_title).toBe('Previous holder');
      expect((await server.inject({ url: `/catalog/projects/${indexedId}`, headers: { cookie } })).statusCode).toBe(404);
      expect((await resumed.reconciliation(session.id)).projects.map(({ status, verified }) => [status, verified])).toEqual([['restored', true], ['restored', true]]);
      await indexer.rescan();
      expect(await identity(indexedId)).toEqual(indexedAssets);
      expect(await identity(added.projectId)).toEqual(addedAssets);
      expect(await readFile(join(source, indexedPath, 'files/Body-v2.STL'), 'utf8')).toBe('indexed mesh');
      const originalManifest = await readFile(join(managed, existing.managedPath, 'project.json'));
      let republish = await command(await create(), 'selection', { roots: [indexedPath], layout: 'standardize' });
      republish = await command(await command(republish, 'plan'), 'organize');
      await resumed.tick();
      republish = await command(await resumed.get(republish.id), 'publish');
      await resumed.tick();
      expect((await resumed.get(republish.id)).publication).toMatchObject({ state: 'published',
        projects: [{ projectId: indexedId, managedPath: `projects/${indexedId}-holder-2`, status: 'published' }] });
      expect(await identity(indexedId)).toEqual(indexedAssets);
      expect(await readFile(join(managed, existing.managedPath, 'project.json'))).toEqual(originalManifest);
    } finally {
      await pool.query('UPDATE assets SET current_version_id=NULL WHERE project_id=ANY($1::bigint[])', [ids]);
      await pool.query('DELETE FROM asset_versions WHERE asset_id IN (SELECT id FROM assets WHERE project_id=ANY($1::bigint[]))', [ids]);
      await pool.query('DELETE FROM assets WHERE project_id=ANY($1::bigint[])', [ids]);
      await pool.query('DELETE FROM projects WHERE id=ANY($1::bigint[])', [ids]);
    }
  });

  it('resumes an interrupted copy without replacing foreign bytes and blocks rollback after originals change', async () => {
    const suffix = randomUUID().slice(0, 8);
    const sourcePath = `Retry-${suffix}`;
    const originalPath = join(source, sourcePath, 'Holder.stl');
    await mkdir(dirname(originalPath));
    await writeFile(originalPath, 'retry model');
    let session = await command(await create(), 'selection', { roots: [sourcePath], layout: 'preserve' });
    session = await command(await command(session, 'plan'), 'organize');
    await service.tick();
    session = await command(await service.get(session.id), 'publish');
    const key = session.projects[0].key;
    const reserved = (await pool.query<{ item: { projectId: string; managedPath: string } }>(
      `SELECT snapshot->'publicationItems'->$2 AS item FROM legacy_import_sessions WHERE id=$1`, [session.id, key])).rows[0].item;
    const destination = join(managed, reserved.managedPath);
    const file = join(destination, 'Holder.stl');
    const staged = join(intake, 'legacy-imports', session.id, 'organized', key, 'Holder.stl');
    try {
      await mkdir(destination, { recursive: true });
      await writeFile(file, 'foreign');
      await service.tick();
      session = await service.get(session.id);
      expect(session.publication).toMatchObject({ state: 'publication_failed', projects: [] });
      expect(await readFile(file, 'utf8')).toBe('foreign');
      await rm(file);
      await writeFile(staged, 'corrupt');
      await command(session, 'publish');
      await service.tick();
      session = await service.get(session.id);
      expect(session.publication?.state).toBe('publication_failed');
      expect(await readFile(join(destination, 'project.json'), 'utf8')).toContain(reserved.projectId);
      await writeFile(staged, 'retry model');
      const { link } = await vi.importActual<typeof fs>('node:fs/promises');
      const readOnly = vi.spyOn(fs, 'link').mockImplementation(async (from, to) => {
        if (to === file) throw Object.assign(new Error('synthetic read-only mount'), { code: 'EROFS' });
        return link(from, to);
      });
      await command(session, 'publish');
      try { await service.tick(); } finally { readOnly.mockRestore(); }
      const resumed = restart();
      session = await resumed.get(session.id);
      expect(session.publication).toMatchObject({ state: 'publication_failed', projects: [], error: expect.stringContaining('mount mode') });
      expect((await pool.query('SELECT id FROM projects WHERE id=$1', [reserved.projectId])).rows).toEqual([]);
      await resumed.publish(session.id, session.revision);
      await resumed.tick();
      session = await resumed.get(session.id);
      expect(session.publication).toMatchObject({ state: 'published', projects: [{ projectId: reserved.projectId }] });
      expect(await readFile(file, 'utf8')).toBe('retry model');

      const backup = await fixture({});
      const replacement = await fixture({});
      await cp(managed, backup, { recursive: true, preserveTimestamps: true });
      await cp(backup, replacement, { recursive: true, preserveTimestamps: true });
      const asset = (await pool.query<Parameters<typeof openManagedFile>[1]>(
        'SELECT relative_path,size_bytes,mtime_ms,content_hash FROM assets WHERE project_id=$1', [reserved.projectId])).rows[0];
      const restored = await openManagedFile(replacement, asset);
      try { expect(await restored.readFile('utf8')).toBe('retry model'); } finally { await restored.close(); }
      const restoredPath = join(replacement, asset.relative_path);
      const restoredMtime = (await fs.stat(restoredPath)).mtime;
      await writeFile(restoredPath, 'wrong model');
      await fs.utimes(restoredPath, restoredMtime, restoredMtime);
      await expect(openManagedFile(replacement, asset)).rejects.toThrow('content changed');
      await cp(backup, replacement, { recursive: true, preserveTimestamps: true });
      const replaced = createLegacyImportService(pool, { root: source, importStorage: { intakeRoot: intake, managedRoot: replacement } });
      await expect(replaced.rollback(session.id, session.revision)).rejects.toThrow('configuration changed');
      const savedManaged = join(backup, 'approved-mount');
      await rename(managed, savedManaged);
      await rename(replacement, managed);
      try {
        await expect(restart().rollback(session.id, session.revision)).rejects.toThrow('mount was replaced');
        await expect(restart().reconciliation(session.id)).rejects.toThrow('mount was replaced');
      } finally {
        await rename(managed, replacement);
        await rename(savedManaged, managed);
      }
      expect(await resumed.get(session.id)).toEqual(session);

      await writeFile(originalPath, 'original changed');
      await command(session, 'rollback');
      await service.tick();
      session = await service.get(session.id);
      expect(session.publication).toMatchObject({ state: 'rollback_failed', projects: [{ status: 'published' }] });
      expect((await server.inject({ url: `/catalog/projects/${reserved.projectId}`, headers: { cookie } })).statusCode).toBe(200);
      await writeFile(file, 'tampered managed copy');
      expect((await service.reconciliation(session.id)).projects[0]).toMatchObject({ verified: false });
    } finally {
      await pool.query('UPDATE assets SET current_version_id=NULL WHERE project_id=$1', [reserved.projectId]);
      await pool.query('DELETE FROM asset_versions WHERE asset_id IN (SELECT id FROM assets WHERE project_id=$1)', [reserved.projectId]);
      await pool.query('DELETE FROM assets WHERE project_id=$1', [reserved.projectId]);
      await pool.query('DELETE FROM projects WHERE id=$1', [reserved.projectId]);
    }
  });
});