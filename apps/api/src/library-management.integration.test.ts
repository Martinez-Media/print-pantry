import { createHash, randomUUID } from 'node:crypto';
import { link, mkdtemp, mkdir, lstat, readFile, readdir, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join } from 'node:path';
import { Readable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDatabase, createPool, libraryMutationLock, runMigrations } from '@print-pantry/db';
import { createLibraryIndexer, ScanInProgressError } from '@print-pantry/indexer';
import type { LibraryManagementResponse, LibraryMigrationJob, LibraryReorganizationPlan, LibraryReview, ProjectEdits, ProjectWorkspaceStatus } from '@print-pantry/contracts';
import { hashPassword } from './auth.js';
import { buildServer } from './server.js';
import { createPreviewWorker } from './preview-worker.js';
import { projectSlug } from './import-storage.js';
import * as importStorage from './import-storage.js';
import * as publicationStorage from './publication-storage.js';
import * as libraryFiles from './files.js';
import { fixtureZip } from './import-fixture.js';
import { ingestProjectEdit } from './project-edits.js';
import { requestFiles, selectionFiles } from './print-files.js';
import { assertRestorable } from './project-edit-storage.js';

const database = process.env.TEST_DATABASE_URL;
if (!database || new URL(database).pathname !== '/print_pantry_test') throw new Error('An isolated test database is required');
const pool = createPool(database);
const prefix = `library-test-${randomUUID().slice(0, 8)}`;
const users = ['operator', 'requester'].map((role) => ({ id: randomUUID(), name: `${prefix}-${role}`, role }));
const projectIds: string[] = [];
const categoryIds: string[] = [];
const extraRoots: string[] = [];
const scanIds: string[] = [];
let root: string;
let managedRoot: string;
let intakeRoot: string;
let server: ReturnType<typeof buildServer>;
let cookies: string[];
let scanning = false;
const indexer = {
  getStatus: () => ({ running: scanning, lastScan: null }),
  rescan: async () => { throw new Error('Dry run tests never scan a library'); },
};
const headers = (operator = true) => ({ cookie: cookies[operator ? 0 : 1] });
async function historicalRequest(app: ReturnType<typeof buildServer>, projectId: string, assetId: string, versionId: string) {
  await pool.query("UPDATE projects SET storage_kind='managed' WHERE id=$1", [projectId]);
  await pool.query("UPDATE assets SET storage_kind='managed' WHERE project_id=$1", [projectId]);
  try {
    return await app.inject({ method: 'POST', url: '/requests', headers: headers(false), payload: {
      projectId, selected: [{ assetId, versionId }], quantity: 1,
    } });
  } finally {
    await pool.query("UPDATE projects SET storage_kind='legacy' WHERE id=$1", [projectId]);
    await pool.query("UPDATE assets SET storage_kind='legacy' WHERE project_id=$1", [projectId]);
  }
}
const base = '/library/reorganization-plans';

beforeAll(async () => {
  await runMigrations(database);
  root = await mkdtemp(join(tmpdir(), 'pantry-library-preview-'));
  managedRoot = await mkdtemp(join(tmpdir(), 'pantry-library-destination-'));
  intakeRoot = await mkdtemp(join(tmpdir(), 'pantry-edit-intake-'));
  extraRoots.push(intakeRoot);
  const hash = await hashPassword('synthetic library passphrase');
  for (const user of users) await pool.query(
    'INSERT INTO users (id,username,password_hash,role,can_access_source_files) VALUES ($1,$2,$3,$4,true)',
    [user.id, user.name, hash, user.role],
  );
  server = buildServer(pool, { pool, root, managedRoot, indexer, secureCookie: false, importStorage: { intakeRoot, managedRoot } });
  cookies = [];
  for (const user of users) {
    const result = await server.inject({ method: 'POST', url: '/auth/login', payload: { username: user.name, password: 'synthetic library passphrase' } });
    expect(result.statusCode).toBe(200);
    cookies.push(result.headers['set-cookie']!.toString().split(';')[0]);
  }
});
afterAll(async () => {
  try {
    await server?.close();
    await pool.query('DELETE FROM library_reviews WHERE created_by=$1', [users[0].id]);
    await pool.query('DELETE FROM library_migration_projects WHERE migration_id IN (SELECT id FROM library_migrations WHERE created_by=ANY($1::uuid[]))', [users.map((user) => user.id)]);
    await pool.query('DELETE FROM library_migrations WHERE created_by=ANY($1::uuid[])', [users.map((user) => user.id)]);
    await pool.query('DELETE FROM library_reorganization_plans WHERE created_by=ANY($1::uuid[])', [users.map((user) => user.id)]);
    await pool.query('DELETE FROM print_request_history WHERE request_id IN (SELECT id FROM print_requests WHERE project_id=ANY($1::bigint[]))', [projectIds]);
    await pool.query('DELETE FROM print_request_files WHERE request_id IN (SELECT id FROM print_requests WHERE project_id=ANY($1::bigint[]))', [projectIds]);
    await pool.query('DELETE FROM print_requests WHERE project_id=ANY($1::bigint[])', [projectIds]);
    await pool.query('DELETE FROM project_workspaces WHERE project_id=ANY($1::bigint[])', [projectIds]);
    await pool.query('DELETE FROM project_snapshots WHERE project_id=ANY($1::bigint[])', [projectIds]);
    await pool.query('DELETE FROM project_edits WHERE project_id=ANY($1::bigint[])', [projectIds]);
    await pool.query('UPDATE assets SET current_version_id=NULL WHERE project_id=ANY($1::bigint[])', [projectIds]);
    await pool.query('DELETE FROM asset_versions WHERE asset_id IN (SELECT id FROM assets WHERE project_id=ANY($1::bigint[]))', [projectIds]);
    await pool.query('DELETE FROM assets WHERE project_id=ANY($1::bigint[])', [projectIds]);
    await pool.query('DELETE FROM project_sources WHERE project_id=ANY($1::bigint[])', [projectIds]);
    await pool.query('DELETE FROM projects WHERE id=ANY($1::bigint[])', [projectIds]);
    await pool.query('DELETE FROM categories WHERE id=ANY($1::uuid[])', [categoryIds]);
    await pool.query('DELETE FROM scan_errors WHERE run_id=ANY($1::uuid[])', [scanIds]);
    await pool.query('DELETE FROM scan_runs WHERE id=ANY($1::uuid[])', [scanIds]);
    await pool.query('DELETE FROM sessions WHERE user_id=ANY($1::uuid[])', [users.map((user) => user.id)]);
    await pool.query('DELETE FROM users WHERE id=ANY($1::uuid[])', [users.map((user) => user.id)]);
  } finally {
    await pool.end();
    if (root) await rm(root, { recursive: true, force: true });
    if (managedRoot) await rm(managedRoot, { recursive: true, force: true });
    for (const path of extraRoots) await rm(path, { recursive: true, force: true });
  }
});
async function project(path = `Legacy/${randomUUID()}`, storageKind = 'legacy', id?: string, storageRoot = root) {
  const row = (await pool.query<{ id: string }>(`INSERT INTO projects
    (id,name,relative_path,storage_kind,description,tags,designer,license,notes)
    VALUES (coalesce($1::bigint,nextval('project_id_seq')),$2,$3,$4,'Keep description',ARRAY['keep-tag'],'Keep designer','Keep license','Keep notes') RETURNING id`,
  [id ?? null, `${prefix} Reviewed Holder`, path, storageKind])).rows[0];
  projectIds.push(row.id);
  await mkdir(join(storageKind === 'managed' ? managedRoot : storageRoot, path), { recursive: true });
  return { id: row.id, relativePath: path, storageKind };
}
async function asset(owner: Awaited<ReturnType<typeof project>>, path = 'models/Small/part.stl', storageRoot = root,
  bytes = Buffer.from('Synthetic model bytes; no website access.')) {
  const relative = `${owner.relativePath}/${path}`;
  const absolute = join(storageRoot, relative);
  await mkdir(dirname(absolute), { recursive: true });
  await writeFile(absolute, bytes);
  const stat = await lstat(absolute);
  const id = randomUUID();
  const versionId = randomUUID();
  const hash = createHash('sha256').update(bytes).digest('hex');
  await pool.query(`INSERT INTO assets
    (id,project_id,relative_path,project_relative_path,name,kind,extension,size_bytes,mtime_ms,inode,device,content_hash)
    VALUES ($1,$2,$3,$4,$5,'mesh',$6,$7,$8,$9,$10,$11)`,
  [id, owner.id, relative, path, basename(path), extname(path), stat.size, Math.trunc(stat.mtimeMs), stat.ino, stat.dev, hash]);
  await pool.query(`INSERT INTO asset_versions (id,asset_id,content_hash,size_bytes,mtime_ms) VALUES ($1,$2,$3,$4,$5)`,
    [versionId, id, hash, stat.size, Math.trunc(stat.mtimeMs)]);
  await pool.query('UPDATE assets SET current_version_id=$1,storage_kind=$3 WHERE id=$2', [versionId, id, owner.storageKind]);
  return { id, versionId, absolute, bytes, hash, path };
}
async function preview(ids: string[], configured = server) {
  const result = await configured.inject({ method: 'POST', url: base, headers: headers(), payload: { projectIds: ids } });
  expect(result.statusCode).toBe(200);
  return result.json<LibraryReorganizationPlan>();
}
async function catalogSnapshot(id: string) {
  return (await pool.query(`SELECT to_jsonb(p) AS project,
    (SELECT jsonb_agg(to_jsonb(a) ORDER BY a.id) FROM assets a WHERE a.project_id=p.id) AS assets,
    (SELECT jsonb_agg(to_jsonb(v) ORDER BY v.id) FROM asset_versions v JOIN assets a ON a.id=v.asset_id WHERE a.project_id=p.id) AS versions,
    (SELECT jsonb_agg(to_jsonb(r) ORDER BY r.id) FROM print_requests r WHERE r.project_id=p.id) AS requests,
    (SELECT jsonb_agg(to_jsonb(s) ORDER BY s.id) FROM project_sources s WHERE s.project_id=p.id) AS sources,
    (SELECT jsonb_agg(to_jsonb(f) ORDER BY f.id) FROM print_request_files f JOIN print_requests r ON r.id=f.request_id WHERE r.project_id=p.id) AS selections
    FROM projects p WHERE p.id=$1`, [id])).rows[0];
}
const codes = (plan: LibraryReorganizationPlan) => [...plan.issues, ...plan.projects.flatMap((item) => item.issues)].map((item) => item.code);

describe('managed library review', () => {
  const url = '/library/reviews';
  const compare = (id: string, projectIds: string[], operator = true) =>
    server.inject({ method: 'POST', url, headers: headers(operator), payload: { id, projectIds } });
  it('limits access and selection and rejects unavailable or stale evidence', async () => {
    const owner = await project(`Review/${randomUUID()}`, 'managed');
    const file = await asset(owner, 'models/Left+Panel+Clip.stl', managedRoot);
    const id = randomUUID();
    expect((await compare(id, [owner.id], false)).statusCode).toBe(403);
    expect((await compare(id, [owner.id, owner.id])).statusCode).toBe(400);
    expect((await compare(id, [(await project()).id])).statusCode).toBe(409);
    const result = await compare(id, [owner.id]);
    expect(result.statusCode, result.body).toBe(200);
    const review = result.json<LibraryReview>();
    expect(review.ai).toBeNull();
    expect(review.findings).toMatchObject([{ before: 'Left+Panel+Clip.stl', after: 'Left Panel Clip.stl' }]);
    expect((await compare(id, [owner.id])).json()).toEqual(review);
    expect((await server.inject({ url: `${url}/${id}`, headers: headers(false) })).statusCode).toBe(403);
    const decision = { method: 'POST' as const, url: `${url}/${id}/decision`, headers: headers(),
      payload: { expectedRevision: 0, findingId: review.findings[0].id, action: 'apply' } };
    expect((await server.inject({ ...decision, headers: headers(false) })).statusCode).toBe(403);
    await pool.query(`UPDATE projects SET english_title='Manual correction' WHERE id=$1`, [owner.id]);
    expect((await server.inject(decision)).statusCode).toBe(409);
    expect((await pool.query('SELECT display_name FROM asset_versions WHERE id=$1', [file.versionId])).rows[0].display_name).toBeNull();
  });

  it('compares complete records, flags matching bounds without calling them copies and never applies inspection notes', async () => {
    const owner = await project(`Review/${randomUUID()}`, 'managed');
    const mesh = Buffer.alloc(134);
    mesh.writeUInt32LE(1, 80);
    mesh.writeFloatLE(20, 108);
    mesh.writeFloatLE(10, 124);
    await asset(owner, 'models/first.stl', managedRoot, mesh);
    mesh[0] = 1;
    await asset(owner, 'models/second.stl', managedRoot, mesh);
    mesh.writeFloatLE(1, 96);
    await asset(owner, 'models/third.stl', managedRoot, mesh);
    const id = randomUUID();
    const result = await compare(id, [owner.id]);
    expect(result.statusCode, result.body).toBe(200);
    const review = result.json<LibraryReview>();
    expect(review.compared).toBe(3);
    expect(review.findings).toMatchObject([
      { kind: 'inspect', after: null, reason: expect.stringContaining('triangle records'), evidence: expect.any(Array) },
      { kind: 'inspect', after: null, reason: expect.stringContaining('spans') },
    ]);
    expect(review.findings.map(f => f.evidence.length)).toEqual([2, 3]);
    const decide = (action: string) => server.inject({ method: 'POST', url: `${url}/${id}/decision`, headers: headers(),
      payload: { expectedRevision: 0, findingId: review.findings[0].id, action } });
    expect((await decide('apply')).statusCode).toBe(400);
    expect((await decide('dismiss')).statusCode).toBe(200);
    expect((await decide('dismiss')).statusCode).toBe(409);
  });

  it('undoes only the approved override even when an unrelated project has changed', async () => {
    const a = await project(`Review/${randomUUID()}`, 'managed');
    const b = await project(`Review/${randomUUID()}`, 'managed');
    await asset(a, 'models/Desk+Left+Panel.stl', managedRoot);
    await asset(b, 'models/Desk+Right+Panel.stl', managedRoot);
    const id = randomUUID();
    const review = (await compare(id, [a.id, b.id])).json<LibraryReview>();
    const item = review.findings.find(f => f.projectId === a.id && f.kind === 'file')!;
    const decide = (action: string, expectedRevision: number, findingId = item.id) => server.inject({
      method: 'POST', url: `${url}/${id}/decision`, headers: headers(), payload: { expectedRevision, findingId, action },
    });
    expect((await decide('apply', 0)).statusCode).toBe(200);
    await pool.query(`UPDATE projects SET english_title='Different title' WHERE id=$1`, [b.id]);
    expect((await decide('undo', 1)).statusCode).toBe(200);
    expect((await decide('apply', 2, review.findings.find(f => f.projectId === b.id && f.kind === 'file')!.id)).statusCode).toBe(409);
    const detail = (await server.inject({ url: `/catalog/projects/${a.id}`, headers: headers(false) })).json().project;
    expect(detail.files[0].name).toBe('Desk+Left+Panel.stl');
  });

  it('blocks a competing title at approval and shows the conflict on a new review', async () => {
    const a = await project(`Review/${randomUUID()}`, 'managed');
    const b = await project(`Review/${randomUUID()}`, 'managed');
    await pool.query(`UPDATE projects SET name='Shelf+Clip+Assembly' WHERE id=$1`, [a.id]);
    const id = randomUUID();
    const review = (await compare(id, [a.id])).json<LibraryReview>();
    expect(review.findings[0].after).toBe('Shelf Clip Assembly');
    await pool.query(`UPDATE projects SET english_title='SHELF CLIP ASSEMBLY' WHERE id=$1`, [b.id]);
    const result = await server.inject({ method: 'POST', url: `${url}/${id}/decision`, headers: headers(),
      payload: { expectedRevision: 0, findingId: review.findings[0].id, action: 'apply' } });
    expect(result.statusCode).toBe(409);
    expect((await compare(randomUUID(), [a.id])).json().findings[0]).toMatchObject({ kind: 'inspect', after: null });
  });
});

describe('read-only library management and saved migration dry runs', () => {
  it('requires operator access on every endpoint and validates exact project-count and bigint bounds', async () => {
    const owner = await project();
    const payload = { projectIds: [owner.id] };
    for (const path of ['/library/management', `${base}/${randomUUID()}`]) {
      expect((await server.inject({ url: path })).statusCode).toBe(401);
      expect((await server.inject({ url: path, headers: headers(false) })).statusCode).toBe(403);
    }
    expect((await server.inject({ method: 'POST', url: base, payload })).statusCode).toBe(401);
    expect((await server.inject({ method: 'POST', url: base, payload, headers: headers(false) })).statusCode).toBe(403);
    for (const ids of [[], [owner.id, owner.id], ['9223372036854775808'], Array.from({ length: 26 }, (_, i) => String(i + 1))]) {
      expect((await server.inject({ method: 'POST', url: base, headers: headers(), payload: { projectIds: ids } })).statusCode).toBe(400);
    }
    expect((await server.inject({ method: 'POST', url: base, headers: headers(), payload: { projectIds: ['9223372036854775807'] } })).statusCode).toBe(404);
    const owners = await Promise.all(Array.from({ length: 25 }, () => project()));
    expect((await preview(owners.map((item) => item.id))).projects).toHaveLength(25);
  });

  async function approveMigration(plan: LibraryReorganizationPlan, configured = server) {
    const result = await configured.inject({ method: 'POST', url: `${base}/${plan.id}/migrate`, headers: headers(), payload: {
      expectedFingerprint: plan.fingerprint, confirmRetainedCopies: true, acknowledgeWarnings: true,
    } });
    expect(result.statusCode).toBe(200);
    return result.json<LibraryMigrationJob>();
  }
  async function migrationAction(job: LibraryMigrationJob, projectId: string, action: 'copy' | 'activate' | 'restore', configured = server) {
    return configured.inject({ method: 'POST', url: `/library/migrations/${job.id}/projects/${projectId}`, headers: headers(),
      payload: { expectedRevision: job.revision, action } });
  }
  async function successfulAction(job: LibraryMigrationJob, projectId: string, action: 'copy' | 'activate' | 'restore', configured = server) {
    const response = await migrationAction(job, projectId, action, configured);
    expect(response.statusCode, response.body).toBe(200);
    return response.json<LibraryMigrationJob>();
  }
  async function migrationStatus(id: string, configured = server) {
    const response = await configured.inject({ url: `/library/migrations/${id}`, headers: headers() });
    expect(response.statusCode).toBe(200);
    return response.json<LibraryMigrationJob>();
  }

  describe('operator project edits', () => {
    const model = (profile: string) => fixtureZip([
      { name: '[Content_Types].xml', bytes: Buffer.from('<Types/>') },
      { name: '3D/3dmodel.model', bytes: Buffer.from('<model/>') },
      { name: 'Metadata/project_settings.config', bytes: Buffer.from(profile) },
    ]);
    const stl = Buffer.from('solid part\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid part');
    const url = (id: string) => `/catalog/projects/${id}/edits`;
    const upload = (id: string, name: string, payload: Buffer, expectedRevision = 0, key: string = randomUUID(), operator = true) =>
      server.inject({ method: 'POST', url: `${url(id)}?name=${encodeURIComponent(name)}&uploadKey=${key}&expectedRevision=${expectedRevision}`,
        headers: { ...headers(operator), 'content-type': 'application/octet-stream' }, payload });
    const decide = (id: string, edit: string, expectedRevision: number, action = 'publish', operator = true) =>
      server.inject({ method: 'POST', url: `${url(id)}/${edit}/${action}`, headers: headers(operator), payload: { expectedRevision } });
    const download = (path: string, operator = true) => server.inject({ url: path.replace(/^\/api/, ''), headers: headers(operator) });
    const list = async (id: string) => (await download(url(id))).json<ProjectEdits>();

    async function workingFolder() {
      const workspaceRoot = await mkdtemp(join(tmpdir(), 'pantry-workspace-'));
      extraRoots.push(workspaceRoot);
      const owner = await project(`projects/${randomUUID()}`, 'managed');
      const original = await asset(owner, 'models/Test plate.3mf', managedRoot, model('original'));
      const options = { pool, root, indexer, managedRoot, importStorage: { intakeRoot, managedRoot },
        secureCookie: false, workspaceRoot, workspaceClientMountPrefix: '/Volumes/Test Work' };
      const endpoint = `/catalog/projects/${owner.id}/workspace`;
      let app = buildServer(pool, options);
      const get = (operator = true) => app.inject({ url: endpoint, headers: headers(operator) });
      const status = async () => (await get()).json<ProjectWorkspaceStatus>();
      const post = (action: string, payload: object, operator = true, actor = users[0].id) => app.inject({
        method: 'POST', url: `${endpoint}/${action}`, headers: { ...headers(operator), 'x-expected-operator': actor }, payload,
      });
      const enable = async (layout?: 'flat' | 'tree') => {
        const response = await post('enable', { expectedRevision: 0, layout });
        expect(response.statusCode, response.body).toBe(200);
        const folder = response.json<ProjectWorkspaceStatus>().folder!;
        const directory = join(workspaceRoot, basename(folder.clientPath!));
        const command = { expectedRevision: 0, folderId: folder.id };
        const copy = { ...command, assetId: original.id, versionId: original.versionId };
        return { folder, directory, command, copy };
      };
      return { options, workspaceRoot, owner, original, endpoint, get, status, post, enable,
        restart: async () => { await app.close(); app = buildServer(pool, options); await app.ready(); },
        close: async () => {
          await app.close();
          await pool.query('DELETE FROM project_workspaces WHERE project_id=$1', [owner.id]);
        } };
    }

    it('reviews only on demand and publishes a selected tree without changing requests or omitted files', async () => {
      const fixture = await workingFolder();
      const { owner, original, workspaceRoot, status, post } = fixture;
      try {
        const readme = await asset(owner, 'README', managedRoot, Buffer.from('instructions'));
        const helper = await asset(owner, 'lib/helper.scad', managedRoot, Buffer.from('cube(1);'));
        const script = await asset(owner, 'tools/build.py', managedRoot, Buffer.from('print(1)'));
        await pool.query("UPDATE assets SET kind='other' WHERE id=ANY($1::uuid[])", [[readme.id, script.id]]);
        const request = await server.inject({ method: 'POST', url: '/requests', headers: headers(false), payload: {
          projectId: owner.id, selected: [{ assetId: original.id, versionId: original.versionId }], quantity: 1,
        } });
        expect(request.statusCode, request.body).toBe(201);
        const pinned = await requestFiles(pool, request.json().request.id, false);
        const before = await catalogSnapshot(owner.id);
        expect((await download(fixture.endpoint)).json()).toMatchObject({ configured: false, folder: null });
        expect((await fixture.get(false)).statusCode).toBe(403);
        expect((await post('enable', { expectedRevision: 0 }, false)).statusCode).toBe(403);
        expect((await post('enable', { expectedRevision: 0 }, true, users[1].id)).statusCode).toBe(403);
        expect(await readdir(workspaceRoot)).toEqual([]);
        const { directory, folder, command, copy } = await fixture.enable();
        expect(folder.layout).toBe('tree');
        expect(folder.clientPath).toBe(`/Volumes/Test Work/${basename(directory)}`);
        const switched = await server.inject({ url: fixture.endpoint, headers: { ...headers(), 'x-expected-operator': users[1].id } });
        expect(switched.statusCode).toBe(403);
        expect(switched.body).not.toContain(folder.id);
        await expect(assertRestorable(pool, [owner.id])).rejects.toThrow('Disconnect');
        expect((await post('copy', { ...copy, versionId: randomUUID() })).statusCode).toBe(409);
        expect((await post('copy', copy, false)).statusCode).toBe(403);
        const response = await post('copy', copy);
        expect(response.statusCode, response.body).toBe(200);
        expect(response.json().folder.files[0].clientPath).toBe(`${folder.clientPath}/${original.path}`);
        const working = join(directory, original.path);
        expect(await readFile(working)).toEqual(original.bytes);
        expect((await post('copy', copy)).statusCode).toBe(409);
        await writeFile(working, original.bytes);
        expect((await post('refresh', command)).json().folder.files[0].change).toBeNull();
        const sources = [readme, script].map(({ id, versionId }) => ({ assetId: id, versionId }));
        expect((await post('copy-files', { ...command, sources })).json().copied).toBe(2);
        expect((await list(owner.id)).revision).toBe(0);
        await writeFile(join(workspaceRoot, 'misplaced.stl'), stl);
        for (const name of ['.hidden.stl', 'part.tmp.stl', 'part.stl.partial', '~plate.3mf', 'backup.stl']) {
          await writeFile(join(directory, name), stl);
        }
        const adjusted = model('adjusted');
        await writeFile(working, adjusted);
        await writeFile(join(directory, script.path), 'print(2)');
        await writeFile(join(directory, 'main.scad'), 'include <lib/helper.scad>');
        await writeFile(join(directory, 'skip.txt'), 'unselected');
        await rm(join(directory, readme.path));
        await fixture.restart();
        expect((await status()).folder?.checkedAt).toBeNull();
        const review = (await post('refresh', command)).json<ProjectWorkspaceStatus>().folder!;
        expect(Object.fromEntries(review.files.map(f => [f.path, f.change]))).toEqual({
          'main.scad': 'added', 'skip.txt': 'added', [original.path]: 'modified', [script.path]: 'modified', README: 'removed',
        });
        expect((await list(owner.id)).revision).toBe(0);
        const save = { ...command, reviewId: review.reviewId, names: [original.path, 'main.scad', script.path, readme.path] };
        expect((await post('save', save, false)).statusCode).toBe(403);
        expect((await post('save', { ...save, reviewId: randomUUID() })).statusCode).toBe(409);
        expect((await post('save', { ...save, names: [helper.path] })).statusCode).toBe(409);
        await writeFile(join(directory, readme.path), 'restored during review');
        expect((await post('save', save)).statusCode).toBe(409);
        expect((await list(owner.id)).revision).toBe(0);
        expect(await readdir(join(intakeRoot, 'project-edits', owner.id))).toEqual([]);
        await rm(join(directory, readme.path));
        const saved = await post('save', save);
        expect(saved.statusCode, saved.body).toBe(200);
        expect((await post('save', save)).statusCode).toBe(409);
        const [draft] = (await list(owner.id)).snapshots;
        expect(draft).toMatchObject({ publishedAt: null, fileCount: 4 });
        const url = draft.changes.find(change => change.path === original.path)!.downloadUrl!;
        expect((await download(url)).rawPayload).toEqual(adjusted);
        expect((await download(url, false)).statusCode).toBe(403);
        expect(await catalogSnapshot(owner.id)).toEqual(before);
        expect((await decide(owner.id, draft.id, 0)).statusCode).toBe(409);
        const published = await decide(owner.id, draft.id, 1);
        expect(published.statusCode, published.body).toBe(200);
        expect((await decide(owner.id, draft.id, 1)).json()).toEqual(published.json());
        const current = (await download(`/catalog/projects/${owner.id}`)).json().project.files;
        expect(current).toHaveLength(4);
        expect(current).toEqual(expect.arrayContaining([
          expect.objectContaining({ relativePath: helper.path, versionId: helper.versionId }),
          expect.objectContaining({ relativePath: 'main.scad' }),
          expect.objectContaining({ relativePath: script.path, fileType: 'other' }),
          expect.objectContaining({ relativePath: original.path, versionId: expect.not.stringMatching(original.versionId) }),
        ]));
        expect(await requestFiles(pool, request.json().request.id, false)).toEqual(pinned);
        await expect(selectionFiles(pool, owner.id, [{ assetId: original.id, versionId: original.versionId }], false)).rejects.toThrow('unavailable');
        expect(await readFile(original.absolute)).toEqual(original.bytes);
        const next = { ...command, expectedRevision: 2 };
        const diff = (await post('refresh', next)).json<ProjectWorkspaceStatus>().folder!;
        expect(diff.files.filter(file => file.change).map(file => file.name)).toEqual(['skip.txt']);
        expect((await post('disconnect', next)).statusCode).toBe(200);
        expect((await status()).folder).toBeNull();
        await expect(assertRestorable(pool, [owner.id])).rejects.toThrow('published edits');
        expect(await readFile(join(directory, 'skip.txt'), 'utf8')).toBe('unselected');
      } finally { await fixture.close(); }
    });

    it('keeps path identities across repeated publications and a fresh checkout with an empty companion file', async () => {
      const fixture = await workingFolder();
      const { owner, original, post, workspaceRoot } = fixture;
      try {
        const { directory, command } = await fixture.enable();
        const name = 'src/build.py';
        await mkdir(join(directory, 'src'));
        await writeFile(join(directory, 'README'), '');
        for (const revision of [0, 2]) {
          await writeFile(join(directory, name), `print(${revision})`);
          const next = { ...command, expectedRevision: revision };
          const review = (await post('refresh', next)).json<ProjectWorkspaceStatus>().folder!;
          const names = review.files.filter(f => f.change).map(f => f.name);
          expect(names).toEqual(revision ? [name] : ['README', name]);
          const save = await post('save', { ...next, reviewId: review.reviewId, names });
          expect(save.statusCode, save.body).toBe(200);
          const [draft] = (await list(owner.id)).snapshots;
          const publication = await decide(owner.id, draft.id, revision + 1);
          expect(publication.statusCode, publication.body).toBe(200);
        }
        const history = (await list(owner.id)).snapshots;
        expect(history).toHaveLength(2);
        expect((await download(history[1].changes.find(c => c.path === name)!.downloadUrl!)).body).toBe('print(0)');
        const files = (await download(`/catalog/projects/${owner.id}`)).json().project.files;
        const sources = files.map(({ id, versionId }: { id: string; versionId: string }) => ({ assetId: id, versionId }));
        const reset = await post('reset', { ...command, expectedRevision: 4, sources });
        expect(reset.statusCode, reset.body).toBe(200);
        const root = join(workspaceRoot, reset.json().folder.relativePath);
        expect(await readFile(join(root, name), 'utf8')).toBe('print(2)');
        expect(await readFile(join(root, 'README'), 'utf8')).toBe('');
        expect(await readFile(join(root, original.path))).toEqual(original.bytes);
      } finally { await fixture.close(); }
    });

    it('copies pinned 3D sources, tracks nested saves and resets without replacing working files or drafts', async () => {
      const fixture = await workingFolder();
      const { owner, original, workspaceRoot, post, status } = fixture;
      try {
        const small = await asset(owner, 'models/Small/base.stl', managedRoot, stl);
        const large = await asset(owner, 'models/Large/base.stl', managedRoot, Buffer.from('second model'));
        const cad = await asset(owner, 'models/plate.scad', managedRoot, Buffer.from('cube(5);'));
        await pool.query("UPDATE assets SET kind='source' WHERE id=$1", [cad.id]);
        const sources = [original, small, large, cad].map(({ id, versionId }) => ({ assetId: id, versionId }));
        const start = await post('enable', { expectedRevision: 0, sources, layout: 'tree' });
        expect(start.statusCode, start.body).toBe(200);
        const { folder, copied } = start.json();
        expect(copied).toBe(4);
        const directory = join(workspaceRoot, folder.relativePath);
        const command = { expectedRevision: 0, folderId: folder.id };
        for (const file of [original, small, large, cad]) expect(await readFile(join(directory, file.path))).toEqual(file.bytes);
        await writeFile(join(directory, cad.path), 'cube(7);');
        await mkdir(join(directory, 'models', 'autosave'));
        await writeFile(join(directory, 'models', 'autosave', 'backup-copy.3mf'), model('ignored'));
        await writeFile(join(directory, 'models', 'autosave', 'plate.3mf'), model('temporary'));
        await writeFile(join(directory, original.path), model('working changes'));
        await rm(join(directory, small.path));
        expect((await post('copy-files', { ...command, sources })).json().copied).toBe(1);
        expect(await readFile(join(directory, small.path))).toEqual(stl);
        expect(await readFile(join(directory, cad.path), 'utf8')).toBe('cube(7);');
        const review = (await post('refresh', command)).json<ProjectWorkspaceStatus>().folder!;
        expect(review.files.filter(f => f.change).map(f => f.path)).toEqual([cad.path, original.path]);
        const saved = await post('save', { ...command, reviewId: review.reviewId, names: [cad.path] });
        expect(saved.statusCode, saved.body).toBe(200);
        expect((await list(owner.id)).snapshots[0].changes.map(edit => edit.path)).toEqual([cad.path]);
        expect((await post('reset', { ...command, sources })).statusCode).toBe(409);
        const reset = { ...command, expectedRevision: 1, sources, layout: 'flat' };
        expect((await post('reset', { ...reset, sources: [{ ...sources[0], versionId: randomUUID() }] })).statusCode).toBe(409);
        expect((await status()).folder?.id).toBe(folder.id);
        expect(await readdir(workspaceRoot)).toEqual([folder.relativePath]);
        await symlink(managedRoot, join(directory, 'models', 'link'));
        expect((await post('refresh', { ...command, expectedRevision: 1 })).statusCode).toBe(422);
        const result = await post('reset', { ...reset, sources: [sources[1]] });
        expect(result.statusCode, result.body).toBe(200);
        const next = result.json().folder;
        expect(next.id).not.toBe(folder.id);
        const target = { expectedRevision: 1, folderId: next.id };
        expect(await readFile(join(workspaceRoot, next.relativePath, 'base (Small).stl'))).toEqual(small.bytes);
        expect((await post('copy', { ...target, ...sources[2] })).statusCode).toBe(200);
        expect(await readFile(join(workspaceRoot, next.relativePath, 'base (Large).stl'))).toEqual(large.bytes);
        expect((await post('copy-files', { ...target, sources })).json().copied).toBe(2);
        expect((await readdir(join(workspaceRoot, next.relativePath))).sort()).toEqual([
          'Test plate.3mf', 'base (Large).stl', 'base (Small).stl', 'plate.scad',
        ]);
        expect((await post('reset', reset)).statusCode).toBe(409);
        expect(await readFile(join(directory, original.path))).toEqual(model('working changes'));
        expect(await readFile(original.absolute)).toEqual(original.bytes);
        expect((await list(owner.id)).revision).toBe(1);
      } finally { await fixture.close(); }
    });

    it('keeps a nested project.json editable in a flat folder without allowing a root manifest copy', async () => {
      const fixture = await workingFolder();
      try {
        const nested = await asset(fixture.owner, 'docs/project.json', managedRoot, Buffer.from('{}'));
        const manifest = await asset(fixture.owner, 'project.json', managedRoot, Buffer.from('{"schemaVersion":1}'));
        const { directory, command } = await fixture.enable('flat');
        const copy = (file: typeof nested) => fixture.post('copy', { ...command, assetId: file.id, versionId: file.versionId });
        expect((await copy(manifest)).statusCode).toBe(400);
        const result = await copy(nested);
        expect(result.statusCode, result.body).toBe(200);
        const [name] = await readdir(directory);
        expect(name).not.toBe('project.json');
        await writeFile(join(directory, name), '{"user":true}');
        const review = (await fixture.post('refresh', command)).json<ProjectWorkspaceStatus>().folder!;
        expect(review.files).toMatchObject([{ path: nested.path, change: 'modified' }]);
        const saved = await fixture.post('save', { ...command, reviewId: review.reviewId, names: [name] });
        expect(saved.statusCode, saved.body).toBe(200);
        expect((await list(fixture.owner.id)).snapshots[0].changes).toMatchObject([{ path: nested.path }]);
      } finally { await fixture.close(); }
    });

    it('rejects overlapping roots, stale file contents, links, nested saves, folder swaps and revoked operators', async () => {
      const fixture = await workingFolder();
      const { workspaceRoot, options, owner, original, post, status } = fixture;
      try {
        for (const path of [root, managedRoot, intakeRoot, dirname(original.absolute), dirname(workspaceRoot)]) {
          options.workspaceRoot = path;
          expect((await post('enable', { expectedRevision: 0 })).statusCode).toBe(503);
        }
        options.workspaceRoot = workspaceRoot;
        const { directory, command, copy } = await fixture.enable('flat');
        await writeFile(original.absolute, model('corrupted'));
        expect((await post('copy', copy)).statusCode).toBe(409);
        expect(await readdir(directory)).toEqual([]);
        const part = join(directory, 'part.stl');
        await symlink(original.absolute, part);
        expect((await post('refresh', command)).statusCode).toBe(422);
        expect((await status()).folder?.error).toMatch(/links/);
        await rm(part);
        await link(original.absolute, part);
        expect((await post('refresh', command)).statusCode).toBe(422);
        await rm(part);
        await mkdir(part);
        expect((await post('refresh', command)).statusCode).toBe(422);
        await rename(directory, `${directory}-old`);
        await mkdir(directory);
        await writeFile(part, stl);
        expect((await post('refresh', command)).statusCode).toBe(409);
        await pool.query('UPDATE users SET disabled_at=now() WHERE id=$1', [users[0].id]);
        try { expect((await post('refresh', command)).statusCode).toBe(401); }
        finally { await pool.query('UPDATE users SET disabled_at=NULL WHERE id=$1', [users[0].id]); }
        expect((await list(owner.id)).edits).toEqual([]);
        expect((await post('disconnect', { ...command, folderId: randomUUID() })).statusCode).toBe(409);
      } finally { await fixture.close(); }
    });

    it('refuses a copy that would take the folder past the scan entry limit', async () => {
      const fixture = await workingFolder();
      try {
        const { directory, command, copy } = await fixture.enable('flat');
        for (let i = 0; i < 150; i++) await writeFile(join(directory, `.placeholder-${i}`), '');
        expect((await fixture.post('copy', copy)).statusCode).toBe(413);
        expect((await fixture.post('refresh', command)).statusCode).toBe(200);
        expect(await readdir(directory)).toHaveLength(150);
      } finally { await fixture.close(); }
    });

    it('rejects invalid models and oversized selections without losing a valid review', async () => {
      const fixture = await workingFolder();
      const { owner, post, status } = fixture;
      const originalLimit = importStorage.importLimits.totalBytes;
      try {
        const { directory, command } = await fixture.enable();
        importStorage.importLimits.totalBytes = stl.length;
        await writeFile(join(directory, 'aux.stl'), stl);
        await writeFile(join(directory, 'invalid.stl'), 'incomplete');
        await writeFile(join(directory, 'too-large.3mf'), model('too much data'));
        await writeFile(join(directory, 'small.stl'), stl);
        expect((await post('refresh', command)).statusCode).toBe(200);
        const folder = (await status()).folder!;
        expect(folder.error).toBeNull();
        expect(folder.files.filter(file => file.error).map(file => file.name)).toEqual(['aux.stl']);
        const save = (...names: string[]) => post('save', { ...command, reviewId: folder.reviewId, names });
        expect((await save('invalid.stl')).statusCode).toBe(422);
        expect((await save('too-large.3mf')).statusCode).toBe(413);
        expect((await list(owner.id)).revision).toBe(0);
        expect((await save('small.stl')).statusCode).toBe(200);
        const [draft] = (await list(owner.id)).snapshots;
        expect((await decide(owner.id, draft.id, 1, 'discard')).statusCode).toBe(200);
        expect((await list(owner.id)).snapshots).toEqual([]);
        expect((await download(draft.changes[0].downloadUrl!)).statusCode).toBe(404);
      } finally {
        importStorage.importLimits.totalBytes = originalLimit;
        await fixture.close();
      }
    });

    it('rejects a save replaced during intake and retries its settled replacement only once', async () => {
      const fixture = await workingFolder();
      const { owner, post } = fixture;
      try {
        const { directory, command } = await fixture.enable();
        const path = join(directory, 'update.3mf');
        await writeFile(path, model('first'));
        const review = async () => (await post('refresh', command)).json().folder.reviewId;
        const save = (reviewId: string) => post('save', { ...command, reviewId, names: ['update.3mf'] });
        const first = await review();
        const replacement = model('final');
        const store = importStorage.storeStream;
        const interrupted = vi.spyOn(importStorage, 'storeStream').mockImplementationOnce(async (...args) => {
          const result = await store(...args);
          await writeFile(join(directory, '.replacement'), replacement);
          await rename(join(directory, '.replacement'), path);
          return result;
        });
        try {
          expect((await save(first)).statusCode).toBe(409);
          expect(interrupted).toHaveBeenCalledTimes(1);
        } finally { interrupted.mockRestore(); }
        expect((await list(owner.id)).revision).toBe(0);
        expect(await readdir(join(intakeRoot, 'project-edits', owner.id))).toEqual([]);
        expect((await save(first)).statusCode).toBe(409);
        const second = await review();
        expect((await Promise.all([save(second), save(second)])).map(r => r.statusCode).sort()).toEqual([200, 409]);
        const edits = await list(owner.id);
        expect(edits.revision).toBe(1);
        expect((await download(edits.snapshots[0].changes[0].downloadUrl!)).rawPayload).toEqual(replacement);
        await writeFile(path, replacement);
        expect((await post('refresh', { ...command, expectedRevision: 1 })).statusCode).toBe(200);
        expect(await list(owner.id)).toEqual(edits);
      } finally { await fixture.close(); }
    });

    it('checks the expected operator before decisions and schedules only the first successful publication', async () => {
      const owner = await project(`projects/${randomUUID()}`, 'managed');
      const [draft] = (await upload(owner.id, 'part.stl', stl)).json<ProjectEdits>().edits;
      const previews = createPreviewWorker(pool);
      const enqueue = vi.spyOn(previews, 'enqueue');
      vi.spyOn(previews, 'start').mockImplementation(() => {});
      const app = buildServer(pool, { pool, root, managedRoot, indexer, secureCookie: false, previews, importStorage: { intakeRoot, managedRoot } });
      const action = (verb: string, actor: string) => app.inject({
        method: 'POST', url: `${url(owner.id)}/${draft.id}/${verb}`,
        headers: { ...headers(), 'x-expected-operator': actor }, payload: { expectedRevision: 1 },
      });
      try {
        for (const verb of ['publish', 'discard']) expect((await action(verb, users[1].id)).statusCode).toBe(403);
        expect((await list(owner.id)).revision).toBe(1);
        expect(enqueue).not.toHaveBeenCalled();
        const published = await action('publish', users[0].id);
        expect(published.statusCode, published.body).toBe(200);
        expect((await action('publish', users[0].id)).json()).toEqual(published.json());
        expect((await action('publish', users[1].id)).statusCode).toBe(403);
        expect(enqueue).toHaveBeenCalledExactlyOnceWith(owner.id);
      } finally { await app.close(); }
    });

    it('keeps repeated 3MF saves private until publication, preserving exact requests, names and earlier bytes', async () => {
      const owner = await project(`projects/${randomUUID()}`, 'managed');
      const original = await asset(owner, 'models/plate.3mf', managedRoot, model('original'));
      await asset(owner, 'models/Plate (EDIT 1).3mf', managedRoot, model('existing label'));
      const requested = await server.inject({ method: 'POST', url: '/requests', headers: headers(false), payload: {
        projectId: owner.id, selected: [{ assetId: original.id, versionId: original.versionId }], quantity: 1,
      } });
      expect(requested.statusCode, requested.body).toBe(201);
      const before = await catalogSnapshot(owner.id);
      const key = randomUUID();
      const first = model('printer 1'), second = model('printer 2');
      const draft = await upload(owner.id, 'plate.3mf', first, 0, key);
      expect(draft.statusCode, draft.body).toBe(200);
      const [one] = draft.json<ProjectEdits>().edits;
      expect(one).toMatchObject({ name: 'plate.3mf', publishedName: 'plate (edit 2).3mf', assetId: null, versionId: null,
        publishedAt: null, contentHash: createHash('sha256').update(first).digest('hex'), sizeBytes: first.length });
      expect((await download(one.downloadUrl)).rawPayload).toEqual(first);
      expect((await upload(owner.id, one.name, first, 0, key)).json()).toEqual(draft.json());
      expect((await upload(owner.id, one.name, second, 1, key)).statusCode).toBe(409);
      expect((await server.inject(url(owner.id))).statusCode).toBe(401);
      for (const response of [await download(url(owner.id), false), await download(one.downloadUrl, false),
        await upload(owner.id, one.name, first, 1, randomUUID(), false),
        await decide(owner.id, one.id, 1, 'publish', false), await decide(owner.id, one.id, 1, 'discard', false)]) {
        expect(response.statusCode).toBe(403);
      }
      expect(await catalogSnapshot(owner.id)).toEqual(before);
      expect((await download(`/catalog/projects/${owner.id}`, false)).json().project.files).toHaveLength(2);
      expect((await upload(owner.id, one.name, second, 0)).statusCode).toBe(409);
      const next = await upload(owner.id, one.name, second, 1);
      expect(next.statusCode, next.body).toBe(200);
      const [two] = next.json<ProjectEdits>().edits;
      expect(two.publishedName).not.toBe(one.publishedName);
      expect((await decide(owner.id, one.id, 1)).statusCode).toBe(409);
      const races = await Promise.all([one, two].map(edit => decide(owner.id, edit.id, 2)));
      expect(races.map(response => response.statusCode).sort(), races.map(response => response.body).join(' ')).toEqual([200, 409]);
      const pending = (await list(owner.id)).edits.find(edit => !edit.publishedAt)!;
      const last = await decide(owner.id, pending.id, 3);
      expect(last.statusCode, last.body).toBe(200);
      expect((await decide(owner.id, pending.id, 3)).json()).toEqual(last.json());
      expect((await decide(owner.id, pending.id, 4, 'discard')).statusCode).toBe(409);
      const published = await list(owner.id);
      expect(published.revision).toBe(4);
      expect(published.edits.map(edit => edit.id)).toEqual([two.id, one.id]);
      const [later, earlier] = published.edits;
      expect(later.assetId).not.toBe(earlier.assetId);
      expect(later.versionId).not.toBe(earlier.versionId);
      expect((await download(later.downloadUrl, false)).rawPayload).toEqual(second);
      expect((await download(earlier.downloadUrl, false)).rawPayload).toEqual(first);
      expect((await download(`/catalog/assets/${earlier.assetId}/download?versionId=${later.versionId}`, false)).statusCode).toBe(410);
      const request = (await download(`/requests/${requested.json().request.id}`, false)).json().request;
      expect(request.selected[0]).toMatchObject({ assetId: original.id, versionId: original.versionId, available: true });
      expect((await download(request.selected[0].downloadUrl, false)).rawPayload).toEqual(original.bytes);
      expect((await download(`/catalog/projects/${owner.id}`, false)).json().project.files).toHaveLength(4);
      const after = await catalogSnapshot(owner.id);
      expect(after.project).toEqual(before.project);
      expect(after.selections).toEqual(before.selections);
      expect(after.assets).toEqual(expect.arrayContaining(before.assets));
      expect(after.versions).toEqual(expect.arrayContaining(before.versions));
    });

    it('rejects invalid inputs, interrupted streams, wrong actors and swapped storage; discard cannot be replayed as publish', async () => {
      const owner = await project(`projects/${randomUUID()}`, 'managed');
      expect((await upload((await project()).id, 'extra.stl', stl)).statusCode).toBe(409);
      for (const name of ['../a.stl', 'a/b.stl', 'a\\b.stl', 'bad.step', 'aux.stl', 'x'.repeat(171) + '.stl']) {
        expect((await upload(owner.id, name, stl)).statusCode).toBe(400);
      }
      expect((await upload(owner.id, 'bad.3mf', stl)).statusCode).toBe(422);
      expect((await upload(owner.id, 'bad.stl', model('wrong type'))).statusCode).toBe(422);
      const endpoint = `${url(owner.id)}?name=extra.stl&uploadKey=${randomUUID()}&expectedRevision=0`;
      for (const [header, value, status] of [
        ['content-type', 'application/json', 415],
        ['content-length', String(importStorage.importLimits.uploadBytes + 1), 413],
        ['x-expected-operator', users[1].id, 403],
      ] as const) {
        const result = await server.inject({ method: 'POST', url: endpoint, payload: stl,
          headers: { ...headers(), 'content-type': 'application/octet-stream', [header]: value } });
        expect(result.statusCode, result.body).toBe(status);
      }
      const options = { root, managedRoot, importStorage: { intakeRoot, managedRoot } };
      const input = { projectId: owner.id, actorId: users[0].id, uploadKey: randomUUID(), name: 'extra.stl', expectedRevision: 0 };
      const broken = Readable.from((async function* () { yield stl; throw new Error('Interrupted transfer'); })());
      await expect(ingestProjectEdit(pool, options, { ...input, stream: broken })).rejects.toThrow('Interrupted transfer');
      await expect(ingestProjectEdit(pool, options, { ...input, actorId: users[1].id, stream: Readable.from(stl) })).rejects.toMatchObject({ status: 403 });
      expect(await readdir(join(intakeRoot, 'project-edits', owner.id))).toEqual([]);
      expect(await list(owner.id)).toEqual({ projectId: owner.id, revision: 0, edits: [], snapshots: [] });
      const [edit] = (await ingestProjectEdit(pool, options, { ...input, stream: Readable.from(stl) })).edits;
      const directory = join(managedRoot, owner.relativePath);
      await rename(directory, directory + '-saved');
      await mkdir(directory);
      expect((await decide(owner.id, edit.id, 1)).statusCode).toBe(409);
      await rename(directory + '-saved', directory);
      const path = join(intakeRoot, 'project-edits', owner.id, edit.id, 'original');
      const mtime = (await lstat(path)).mtime;
      await writeFile(path, Buffer.alloc(stl.length));
      await utimes(path, mtime, mtime);
      expect((await download(edit.downloadUrl)).statusCode).toBe(409);
      expect((await decide(owner.id, edit.id, 1)).statusCode).toBe(409);
      const discarded = await decide(owner.id, edit.id, 1, 'discard');
      expect(discarded.json()).toEqual({ projectId: owner.id, revision: 2, edits: [], snapshots: [] });
      expect((await download(edit.downloadUrl)).statusCode).toBe(404);
      expect((await decide(owner.id, edit.id, 2)).statusCode).toBe(409);
      expect((await upload(owner.id, input.name, stl, 2, input.uploadKey)).statusCode).toBe(409);
    });

    it('recovers an interrupted STL publication without replacing foreign bytes or allowing migration restore', async () => {
      const owner = await project();
      const original = await asset(owner);
      let job = await approveMigration(await preview([owner.id]));
      job = await successfulAction(job, owner.id, 'copy');
      job = await successfulAction(job, owner.id, 'activate');
      const draft = await upload(owner.id, 'extra.stl', stl);
      expect(draft.statusCode, draft.body).toBe(200);
      const [edit] = draft.json<ProjectEdits>().edits;
      const destination = join(managedRoot, 'project-edits', owner.id, edit.id, edit.publishedName);
      const outside = await mkdtemp(join(tmpdir(), 'pantry-edit-outside-'));
      extraRoots.push(outside);
      await mkdir(dirname(dirname(destination)), { recursive: true });
      await symlink(outside, dirname(destination));
      expect((await decide(owner.id, edit.id, 1)).statusCode).toBe(422);
      expect(await readdir(outside)).toEqual([]);
      await rm(dirname(destination));
      await mkdir(dirname(destination), { recursive: true });
      const foreign = Buffer.alloc(stl.length, 1);
      await writeFile(destination, foreign);
      expect((await decide(owner.id, edit.id, 1)).statusCode).toBe(409);
      expect(await readFile(destination)).toEqual(foreign);
      await rm(destination);
      const trigger = `interrupt_${randomUUID().replaceAll('-', '')}`;
      await pool.query(`CREATE FUNCTION ${trigger}() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'simulated catalog interruption'; END; $$;
        CREATE TRIGGER ${trigger} BEFORE UPDATE ON project_edits FOR EACH ROW WHEN (OLD.id='${edit.id}') EXECUTE FUNCTION ${trigger}()`);
      try { expect((await decide(owner.id, edit.id, 1)).statusCode).toBe(503); }
      finally { await pool.query(`DROP TRIGGER ${trigger} ON project_edits; DROP FUNCTION ${trigger}()`); }
      expect(await readFile(destination)).toEqual(stl);
      const inode = (await lstat(destination)).ino;
      expect((await catalogSnapshot(owner.id)).assets).toHaveLength(1);
      expect(await list(owner.id)).toEqual(draft.json());
      const full = vi.spyOn(importStorage, 'storeStream').mockRejectedValue(Object.assign(new Error('No space for a second copy'), { code: 'ENOSPC' }));
      const sync = vi.spyOn(publicationStorage, 'syncDirectoryChain').mockRejectedValueOnce(new Error('Interrupted sync'));
      try {
        expect((await decide(owner.id, edit.id, 1)).statusCode).toBe(503);
        expect(await list(owner.id)).toEqual(draft.json());
        const published = await decide(owner.id, edit.id, 1);
        expect(published.statusCode, published.body).toBe(200);
        expect(full).not.toHaveBeenCalled();
        expect(sync).toHaveBeenCalledTimes(2);
        expect((await download(published.json().edits[0].downloadUrl, false)).rawPayload).toEqual(stl);
      } finally { full.mockRestore(); sync.mockRestore(); }
      expect((await lstat(destination)).ino).toBe(inode);
      expect((await catalogSnapshot(owner.id)).assets).toHaveLength(2);
      const restored = await migrationAction(job, owner.id, 'restore');
      expect(restored.statusCode).toBe(409);
      expect(restored.json().error).toContain('published edits');
      expect(await readFile(original.absolute)).toEqual(original.bytes);
      expect((await catalogSnapshot(owner.id)).project.storage_kind).toBe('managed');
    });
  });

  describe('recoverable copy, verify, activate and restore', () => {
    it('protects every migration route and requires explicit approval acknowledgements', async () => {
      const id = randomUUID();
      for (const [method, url, payload] of [
        ['POST', `${base}/${id}/migrate`, { expectedFingerprint: 'a'.repeat(64), confirmRetainedCopies: true, acknowledgeWarnings: true }],
        ['GET', `/library/migrations/${id}`, undefined],
        ['POST', `/library/migrations/${id}/projects/1`, { expectedRevision: 0, action: 'copy' }],
        ['POST', `/library/migrations/${id}/cancel`, { expectedRevision: 0 }],
      ] as const) {
        expect((await server.inject({ method, url, payload })).statusCode).toBe(401);
        expect((await server.inject({ method, url, payload, headers: headers(false) })).statusCode).toBe(403);
      }
      const owner = await project(); await asset(owner);
      const plan = await preview([owner.id]);
      for (const key of ['confirmRetainedCopies', 'acknowledgeWarnings']) {
        expect((await server.inject({ method: 'POST', url: `${base}/${plan.id}/migrate`, headers: headers(),
          payload: { expectedFingerprint: plan.fingerprint, confirmRetainedCopies: true, acknowledgeWarnings: true, [key]: false } })).statusCode).toBe(400);
      }
      const job = await approveMigration(plan);
      expect(await approveMigration(plan)).toEqual(job);
      const saved = (await server.inject({ url: `${base}/${plan.id}`, headers: headers() })).json<LibraryReorganizationPlan>();
      expect(saved.migration).toEqual(job);
      expect((await migrationAction(job, owner.id, 'activate')).statusCode).toBe(409);
    });

    it('copies first, preserves exact bytes and IDs through activation, serves existing requests, excludes originals on rescan, and restores', async () => {
      const isolated = await mkdtemp(join(tmpdir(), 'pantry-migration-scan-'));
      extraRoots.push(isolated);
      const realIndexer = createLibraryIndexer({ db: createDatabase(pool), root: isolated });
      const configured = buildServer(pool, { pool, root: isolated, managedRoot, indexer: realIndexer, secureCookie: false,
        managedClientMountPrefix: '/synthetic-managed' });
      try {
        const id = String(9007199254740993n + BigInt(`0x${randomUUID().replaceAll('-', '').slice(0, 10)}`));
        const owner = await project(`${prefix}/Migrated Holder`, 'legacy', id, isolated);
        const file = await asset(owner, 'models/Small/part.stl', isolated);
        await mkdir(join(isolated, owner.relativePath, 'empty-docs'));
        await writeFile(join(isolated, owner.relativePath, '.DS_Store'), 'Retained OS metadata');
        const submitted = await historicalRequest(configured, owner.id, file.id, file.versionId);
        expect(submitted.statusCode).toBe(201);
        const requestId = submitted.json().request.id;
        const before = await catalogSnapshot(owner.id);
        const plan = await preview([owner.id], configured);
        let job = await approveMigration(plan, configured);
        job = await successfulAction(job, owner.id, 'copy', configured);
        expect(job.projects[0].status).toBe('copied');
        expect(await catalogSnapshot(owner.id)).toEqual(before);
        await expect(lstat(join(managedRoot, plan.projects[0].destinationPath))).rejects.toMatchObject({ code: 'ENOENT' });
        job = await successfulAction(job, owner.id, 'activate', configured);
        expect(job.status).toBe('completed');
        expect(job.projects[0].status).toBe('activated');
        const after = await catalogSnapshot(owner.id);
        expect(after.versions).toEqual(before.versions);
        expect(after.requests).toEqual(before.requests);
        expect(after.selections).toEqual(before.selections);
        expect(after.sources).toEqual(before.sources);
        expect(after.project).toEqual({ ...before.project, storage_kind: 'managed', relative_path: plan.projects[0].destinationPath });
        expect(after.assets[0]).toMatchObject({ id: file.id, current_version_id: file.versionId, content_hash: file.hash, storage_kind: 'managed', project_relative_path: file.path });
        expect(await readFile(file.absolute)).toEqual(file.bytes);
        expect(await readFile(join(managedRoot, plan.projects[0].destinationPath, file.path))).toEqual(file.bytes);
        expect(await readFile(join(isolated, owner.relativePath, '.DS_Store'), 'utf8')).toBe('Retained OS metadata');
        expect((await lstat(join(managedRoot, plan.projects[0].destinationPath, 'empty-docs'))).isDirectory()).toBe(true);
        const download = await configured.inject({ url: `/catalog/assets/${file.id}/download?versionId=${file.versionId}`, headers: headers(false) });
        expect(download.statusCode).toBe(200);
        expect(download.rawPayload).toEqual(file.bytes);
        const request = (await configured.inject({ url: `/requests/${requestId}`, headers: headers(false) })).json();
        expect(request.request.selected[0]).toMatchObject({ assetId: file.id, versionId: file.versionId, available: true });
        const detail = (await configured.inject({ url: `/catalog/projects/${owner.id}`, headers: headers() })).json();
        expect(detail.project.files[0].clientPath).toContain('/synthetic-managed/');
        const scan = await realIndexer.rescan(); scanIds.push(scan.id);
        expect((await pool.query('SELECT id FROM projects WHERE storage_kind=$1 AND relative_path=$2', ['legacy', owner.relativePath])).rowCount).toBe(0);
        expect((await catalogSnapshot(owner.id)).project).toEqual(after.project);
        await pool.query("UPDATE projects SET name='New managed display title',notes='Keep later edits' WHERE id=$1", [owner.id]);
        job = await successfulAction(job, owner.id, 'restore', configured);
        expect(job.projects[0].status).toBe('restored');
        const restored = await catalogSnapshot(owner.id);
        expect(restored.project).toMatchObject({ storage_kind: 'legacy', relative_path: owner.relativePath, name: 'New managed display title', notes: 'Keep later edits' });
        expect(restored.versions).toEqual(before.versions);
        expect(restored.requests).toEqual(before.requests);
        expect(restored.selections).toEqual(before.selections);
        const rescan = await realIndexer.rescan(); scanIds.push(rescan.id);
        expect((await catalogSnapshot(owner.id)).project.name).toBe('New managed display title');
        const category = await pool.query<{ id: string }>('SELECT id FROM categories WHERE relative_path=$1', [prefix]);
        categoryIds.push(...category.rows.map((row) => row.id));
        expect(await successfulAction(job, owner.id, 'restore', configured)).toEqual(job);
      } finally { await configured.close(); }
    });

    it('releases the catalog connection during inspection and refuses to save a superseded plan', async () => {
      const owner = await project();
      await asset(owner);
      const open = libraryFiles.openLibraryFile;
      const inspect = vi.spyOn(libraryFiles, 'openLibraryFile').mockImplementationOnce(async (...args) => {
        expect(pool.idleCount).toBe(pool.totalCount);
        await pool.query("UPDATE projects SET notes='Concurrent edit' WHERE id=$1", [owner.id]);
        return open(...args);
      });
      try {
        const response = await server.inject({ method: 'POST', url: base, headers: headers(), payload: { projectIds: [owner.id] } });
        expect(response.statusCode).toBe(409);
        expect(response.json().error).toContain('Catalog changed during inspection');
      } finally { inspect.mockRestore(); }
    });

    it('rejects stale previews and same-size content changes even when indexed timestamps still match', async () => {
      const stale = await project(); await asset(stale);
      const oldPlan = await preview([stale.id]);
      await pool.query("UPDATE projects SET notes='New metadata' WHERE id=$1", [stale.id]);
      expect((await server.inject({ method: 'POST', url: `${base}/${oldPlan.id}/migrate`, headers: headers(), payload: {
        expectedFingerprint: oldPlan.fingerprint, confirmRetainedCopies: true, acknowledgeWarnings: true,
      } })).statusCode).toBe(409);
      const owner = await project(); const file = await asset(owner);
      const timestamp = new Date(Math.floor(Date.now() / 1000) * 1000);
      await utimes(file.absolute, timestamp, timestamp);
      await pool.query('UPDATE assets SET mtime_ms=$2 WHERE id=$1', [file.id, timestamp.getTime()]);
      await pool.query('UPDATE asset_versions SET mtime_ms=$2 WHERE id=$1', [file.versionId, timestamp.getTime()]);
      const plan = await preview([owner.id]);
      const job = await approveMigration(plan);
      const stat = await lstat(file.absolute);
      const changed = Buffer.from(file.bytes); changed[0] ^= 1;
      await writeFile(file.absolute, changed);
      await utimes(file.absolute, stat.atime, stat.mtime);
      expect((await lstat(file.absolute)).mtimeMs).toBe(stat.mtimeMs);
      const response = await migrationAction(job, owner.id, 'copy');
      expect(response.statusCode).toBe(409);
      expect(response.json().error).toContain('hash');
      expect((await migrationStatus(job.id)).projects[0].lastError).toContain('hash');
      expect((await catalogSnapshot(owner.id)).project.storage_kind).toBe('legacy');
      const latest = await migrationStatus(job.id);
      const canceled = await server.inject({ method: 'POST', url: `/library/migrations/${job.id}/cancel`, headers: headers(), payload: { expectedRevision: latest.revision } });
      expect(canceled.statusCode).toBe(200);
      expect(canceled.json().status).toBe('canceled');
    });

    it('persists copy failure and retries safely after disk errors without changing original catalog rows', async () => {
      const owner = await project(); const file = await asset(owner);
      const plan = await preview([owner.id]);
      let job = await approveMigration(plan);
      const before = await catalogSnapshot(owner.id);
      const failure = vi.spyOn(importStorage, 'storeStream').mockRejectedValueOnce(Object.assign(new Error('Synthetic disk full'), { code: 'ENOSPC' }));
      try {
        expect((await migrationAction(job, owner.id, 'copy')).statusCode).toBe(500);
      } finally { failure.mockRestore(); }
      expect(await catalogSnapshot(owner.id)).toEqual(before);
      expect(await readFile(file.absolute)).toEqual(file.bytes);
      job = await migrationStatus(job.id);
      expect(job.projects[0]).toMatchObject({ status: 'copying', lastError: 'Synthetic disk full' });
      job = await successfulAction(job, owner.id, 'copy');
      expect(job.projects[0]).toMatchObject({ status: 'copied', lastError: null });
    });

    it('recovers after verified directory publication but failed catalog activation, including across server recreation', async () => {
      const owner = await project(); const file = await asset(owner);
      const plan = await preview([owner.id]);
      let job = await approveMigration(plan);
      job = await successfulAction(job, owner.id, 'copy');
      const trigger = `migration_failure_${randomUUID().replaceAll('-', '')}`;
      await pool.query(`CREATE FUNCTION ${trigger}() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN IF NEW.id=${owner.id} AND NEW.storage_kind='managed' THEN RAISE EXCEPTION 'Synthetic activation failure'; END IF; RETURN NEW; END $$`);
      await pool.query(`CREATE TRIGGER ${trigger} BEFORE UPDATE ON projects FOR EACH ROW EXECUTE FUNCTION ${trigger}()`);
      try { expect((await migrationAction(job, owner.id, 'activate')).statusCode).toBe(500); }
      finally {
        await pool.query(`DROP TRIGGER ${trigger} ON projects`);
        await pool.query(`DROP FUNCTION ${trigger}()`);
      }
      expect((await catalogSnapshot(owner.id)).project.storage_kind).toBe('legacy');
      expect(await readFile(join(managedRoot, plan.projects[0].destinationPath, file.path))).toEqual(file.bytes);
      const previews = createPreviewWorker(pool);
      const enqueue = vi.spyOn(previews, 'enqueue');
      const restarted = buildServer(pool, { pool, root, managedRoot, indexer, secureCookie: false, previews });
      try {
        job = await migrationStatus(job.id, restarted);
        expect(job.projects[0].status).toBe('copied');
        expect(enqueue).not.toHaveBeenCalled();
        const activated = await successfulAction(job, owner.id, 'activate', restarted);
        expect(activated.projects[0].status).toBe('activated');
        expect(await successfulAction(job, owner.id, 'activate', restarted)).toEqual(activated);
        expect(enqueue).toHaveBeenCalledExactlyOnceWith(owner.id);
        expect((await catalogSnapshot(owner.id)).assets[0].id).toBe(file.id);
      } finally { await restarted.close(); }
    });

    it('detects tampered staged/managed copies and refuses restoration when retained originals changed', async () => {
      const owner = await project(); const file = await asset(owner);
      const plan = await preview([owner.id]);
      let job = await approveMigration(plan);
      job = await successfulAction(job, owner.id, 'copy');
      const journal = (await pool.query<{ id: string }>('SELECT id FROM library_migration_projects WHERE migration_id=$1', [job.id])).rows[0];
      const staged = join(managedRoot, `projects/.migration-${journal.id}`, file.path);
      await writeFile(staged, 'Tampered managed copy');
      expect((await migrationAction(job, owner.id, 'activate')).statusCode).toBe(409);
      expect((await catalogSnapshot(owner.id)).project.storage_kind).toBe('legacy');
      await writeFile(staged, file.bytes);
      job = await successfulAction(await migrationStatus(job.id), owner.id, 'activate');
      await writeFile(file.absolute, 'Changed retained original');
      expect((await migrationAction(job, owner.id, 'restore')).statusCode).toBe(409);
      expect((await catalogSnapshot(owner.id)).project.storage_kind).toBe('managed');
    });

    it('coordinates scans and publications and rejects concurrent/stale commands', async () => {
      const owner = await project(); await asset(owner);
      const job = await approveMigration(await preview([owner.id]));
      const client = await pool.connect();
      await client.query('SELECT pg_advisory_lock($1)', [libraryMutationLock]);
      try {
        expect((await migrationAction(job, owner.id, 'copy')).statusCode).toBe(409);
        const real = createLibraryIndexer({ db: createDatabase(pool), root });
        await expect(real.rescan()).rejects.toBeInstanceOf(ScanInProgressError);
      } finally { await client.query('SELECT pg_advisory_unlock($1)', [libraryMutationLock]); client.release(); }
      const copied = await successfulAction(job, owner.id, 'copy');
      expect((await migrationAction(job, owner.id, 'activate')).statusCode).toBe(409);
      expect((await successfulAction(copied, owner.id, 'activate')).projects[0].status).toBe('activated');
    });

    it('cancels remaining projects while keeping activated projects accessible and restorable', async () => {
      const a = await project(); await asset(a);
      const b = await project(); await asset(b);
      let job = await approveMigration(await preview([a.id, b.id]));
      job = await successfulAction(job, a.id, 'copy');
      job = await successfulAction(job, a.id, 'activate');
      const canceled = await server.inject({ method: 'POST', url: `/library/migrations/${job.id}/cancel`, headers: headers(), payload: { expectedRevision: job.revision } });
      expect(canceled.statusCode).toBe(200);
      job = canceled.json<LibraryMigrationJob>();
      expect(job.status).toBe('canceled');
      expect(job.projects.find((item) => item.projectId === a.id)?.status).toBe('activated');
      expect(job.projects.find((item) => item.projectId === b.id)?.status).toBe('canceled');
      expect((await catalogSnapshot(a.id)).project.storage_kind).toBe('managed');
      expect((await catalogSnapshot(b.id)).project.storage_kind).toBe('legacy');
      expect((await migrationAction(job, b.id, 'copy')).statusCode).toBe(409);
      expect((await successfulAction(job, a.id, 'restore')).projects.find((item) => item.projectId === a.id)?.status).toBe('restored');
    });

    it('cancels stale work and recovers a retained-copy rename if the cancellation transaction fails', async () => {
      const owner = await project(); const file = await asset(owner);
      const plan = await preview([owner.id]);
      let job = await approveMigration(plan);
      job = await successfulAction(job, owner.id, 'copy');
      const journal = (await pool.query<{ id: string }>('SELECT id FROM library_migration_projects WHERE migration_id=$1', [job.id])).rows[0];
      await rename(join(managedRoot, `projects/.migration-${journal.id}`), join(managedRoot, plan.projects[0].destinationPath));
      await pool.query("UPDATE projects SET notes='Metadata changed after approval' WHERE id=$1", [owner.id]);
      const trigger = `cancel_failure_${randomUUID().replaceAll('-', '')}`;
      await pool.query(`CREATE FUNCTION ${trigger}() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN IF NEW.id='${job.id}'::uuid AND NEW.status='canceled' THEN RAISE EXCEPTION 'Synthetic cancellation failure'; END IF; RETURN NEW; END $$`);
      await pool.query(`CREATE TRIGGER ${trigger} BEFORE UPDATE ON library_migrations FOR EACH ROW EXECUTE FUNCTION ${trigger}()`);
      const cancel = () => server.inject({ method: 'POST', url: `/library/migrations/${job.id}/cancel`, headers: headers(), payload: { expectedRevision: job.revision } });
      try { expect((await cancel()).statusCode).toBe(500); }
      finally {
        await pool.query(`DROP TRIGGER ${trigger} ON library_migrations`);
        await pool.query(`DROP FUNCTION ${trigger}()`);
      }
      expect(await readFile(join(managedRoot, `projects/.retained-${journal.id}`, file.path))).toEqual(file.bytes);
      await expect(lstat(join(managedRoot, plan.projects[0].destinationPath))).rejects.toMatchObject({ code: 'ENOENT' });
      expect((await cancel()).statusCode).toBe(200);
      const next = await approveMigration(await preview([owner.id]));
      expect(next.id).not.toBe(job.id);
      expect(await readFile(file.absolute)).toEqual(file.bytes);
    });

    it('does not restore over catalog version drift or missing flags', async () => {
      const owner = await project(); const file = await asset(owner);
      let job = await approveMigration(await preview([owner.id]));
      job = await successfulAction(job, owner.id, 'copy');
      job = await successfulAction(job, owner.id, 'activate');
      await pool.query('UPDATE asset_versions SET missing_at=now() WHERE id=$1', [file.versionId]);
      expect((await migrationAction(job, owner.id, 'restore')).statusCode).toBe(409);
      expect((await catalogSnapshot(owner.id)).project.storage_kind).toBe('managed');
      await pool.query('UPDATE asset_versions SET missing_at=NULL WHERE id=$1', [file.versionId]);
      const replacement = randomUUID();
      await pool.query(`INSERT INTO asset_versions (id,asset_id,content_hash,size_bytes,mtime_ms) SELECT $1,asset_id,content_hash,size_bytes,mtime_ms FROM asset_versions WHERE id=$2`, [replacement, file.versionId]);
      await pool.query('UPDATE assets SET current_version_id=$1 WHERE id=$2', [replacement, file.id]);
      expect((await migrationAction(await migrationStatus(job.id), owner.id, 'restore')).statusCode).toBe(409);
      expect((await catalogSnapshot(owner.id)).assets[0].current_version_id).toBe(replacement);
    });

    it('copies the exact 1,000-file / 2,000-entry boundary plus its generated recovery manifest', async () => {
      const source = await mkdtemp(join(tmpdir(), 'pantry-migration-limit-source-'));
      const destination = await mkdtemp(join(tmpdir(), 'pantry-migration-limit-dest-'));
      extraRoots.push(source, destination);
      const configured = buildServer(pool, { pool, root: source, managedRoot: destination, indexer, secureCookie: false });
      try {
        const owner = await project(undefined, 'legacy', undefined, source);
        for (let i = 0; i < 1000; i++) await asset(owner, `variant_${String(i).padStart(4, '0')}/part.stl`, source);
        const plan = await preview([owner.id], configured);
        expect(plan.projects[0].checkedFiles).toBe(1000);
        expect(plan.projects[0].directories).toHaveLength(1000);
        expect(codes(plan)).not.toContain('entry_limit');
        let job = await approveMigration(plan, configured);
        job = await successfulAction(job, owner.id, 'copy', configured);
        expect(job.projects[0].status).toBe('copied');
        expect((await catalogSnapshot(owner.id)).project.storage_kind).toBe('legacy');
      } finally { await configured.close(); }
    }, 60000);
  });

  it('saves an exact ID/path/metadata inventory without changing bytes, asset versions, or print-request snapshots', async () => {
    const id = String(9007199254740993n + BigInt(`0x${randomUUID().replaceAll('-', '').slice(0, 10)}`));
    const owner = await project(undefined, 'legacy', id);
    const categoryId = randomUUID();
    categoryIds.push(categoryId);
    await pool.query("INSERT INTO categories (id,name,relative_path) VALUES ($1,'Tools',$2)", [categoryId, `${prefix}/Tools`]);
    await pool.query('UPDATE projects SET category_id=$1 WHERE id=$2', [categoryId, owner.id]);
    await pool.query(`INSERT INTO project_sources (project_id,source_key,source_url,canonical_url,provider,evidence)
      VALUES ($1,'makerworld:model:123','https://makerworld.com/en/models/123','https://makerworld.com/en/models/123','makerworld','Keep provenance')`, [owner.id]);
    const file = await asset(owner);
    await mkdir(join(root, owner.relativePath, 'empty-folder'));
    await writeFile(join(root, owner.relativePath, '.DS_Store'), 'Retained OS bytes');
    const submitted = await historicalRequest(server, owner.id, file.id, file.versionId);
    expect(submitted.statusCode).toBe(201);
    const before = await catalogSnapshot(owner.id);
    const destinationBefore = await readdir(managedRoot, { recursive: true });
    const result = await preview([owner.id]);
    expect(result.kind).toBe('dry_run');
    expect(result.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(result.additionalBytes).toBe(String(file.bytes.length));
    expect(BigInt(result.availableBytes!)).toBeGreaterThan(0n);
    const item = result.projects[0];
    expect(item.id).toBe(id);
    expect(item.destinationPath).toBe(`projects/${id}-${projectSlug(item.name)}`);
    expect(item.metadata).toMatchObject({ categoryId, description: 'Keep description', tags: ['keep-tag'], designer: 'Keep designer', license: 'Keep license', notes: 'Keep notes' });
    expect(item.category).toBe(`${prefix}/Tools`);
    expect(item.sourceCount).toBe(1);
    expect(item.files).toEqual([{ id: file.id, versionId: file.versionId, sourcePath: `${owner.relativePath}/${file.path}`,
      destinationPath: file.path, contentHash: file.hash, sizeBytes: String(file.bytes.length) }]);
    expect(item.directories).toContain('empty-folder');
    expect(item.checkedFiles).toBe(1);
    expect(item.inspectionComplete).toBe(true);
    expect(codes(result)).toContain('os_metadata');
    expect([...result.issues, ...item.issues].filter((entry) => entry.severity === 'blocker')).toEqual([]);
    expect(await catalogSnapshot(owner.id)).toEqual(before);
    expect(await readFile(file.absolute)).toEqual(file.bytes);
    expect(await readFile(join(root, owner.relativePath, '.DS_Store'), 'utf8')).toBe('Retained OS bytes');
    expect(await readdir(managedRoot, { recursive: true })).toEqual(destinationBefore);
    const restarted = buildServer(pool, { pool, root, managedRoot, indexer, secureCookie: false });
    try {
      const saved = await restarted.inject({ url: `${base}/${result.id}`, headers: headers() });
      expect(saved.json()).toEqual(result);
      const listing = await restarted.inject({ url: `/library/management?q=${encodeURIComponent(owner.relativePath)}`, headers: headers() });
      const data = listing.json<LibraryManagementResponse>();
      expect(data.items.find((entry) => entry.id === id)?.sizeBytes).toBe(String(file.bytes.length));
      expect(data.plans.some((entry) => entry.id === result.id)).toBe(true);
      expect((await restarted.inject({ url: `${base}/${randomUUID()}`, headers: headers() })).statusCode).toBe(404);
    } finally { await restarted.close(); }
  });

  it('blocks changed, missing, unindexed, symlinked, reserved, nonportable, and case-conflicting entries', async () => {
    const changed = await project(); const changedFile = await asset(changed);
    await writeFile(changedFile.absolute, 'Changed source bytes');
    expect(codes(await preview([changed.id]))).toContain('changed_file');
    const missing = await project(); const missingFile = await asset(missing);
    await rm(missingFile.absolute);
    expect(codes(await preview([missing.id]))).toContain('missing_file');
    const unindexed = await project(); await asset(unindexed);
    await writeFile(join(root, unindexed.relativePath, 'unindexed.pdf'), 'Keep this too');
    expect(codes(await preview([unindexed.id]))).toContain('unindexed_file');
    const linked = await project(); const linkedFile = await asset(linked);
    await symlink(linkedFile.absolute, join(root, linked.relativePath, 'linked.stl'));
    expect(codes(await preview([linked.id]))).toContain('unsafe_entry');
    for (const name of ['project.json', 'bad|name.stl']) {
      const unsafe = await project(); await asset(unsafe, name);
      expect(codes(await preview([unsafe.id]))).toContain('destination_paths');
    }
    const collision = await project(); await asset(collision, 'Case.stl'); await asset(collision, 'case.stl');
    expect(codes(await preview([collision.id]))).toContain('destination_paths');
    const directories = await project(); await asset(directories);
    await mkdir(join(root, directories.relativePath, 'Case')); await mkdir(join(root, directories.relativePath, 'case'));
    expect(codes(await preview([directories.id]))).toContain('unsafe_entry');
  });

  it('blocks overlapping project boundaries and existing or case-equivalent managed destinations', async () => {
    const parent = await project(); await asset(parent);
    await project(`${parent.relativePath}/Child`);
    expect(codes(await preview([parent.id]))).toContain('overlapping_boundary');
    const owner = await project(); await asset(owner);
    const first = await preview([owner.id]);
    await mkdir(join(managedRoot, first.projects[0].destinationPath.toUpperCase().replace('PROJECTS/', 'projects/')), { recursive: true });
    expect(codes(await preview([owner.id]))).toContain('destination_conflict');
    const managed = await project(`projects/managed-${randomUUID()}`, 'managed');
    expect(codes(await preview([managed.id]))).toContain('already_managed');
  });

  it('reports missing storage without creating roots or following root symlinks', async () => {
    const owner = await project(); await asset(owner);
    const absent = join(managedRoot, 'not-created');
    const offline = buildServer(pool, { pool, root, managedRoot: absent, indexer, secureCookie: false });
    try {
      expect(codes(await preview([owner.id], offline))).toContain('managed_unavailable');
      await expect(lstat(absent)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally { await offline.close(); }
    const alias = join(managedRoot, 'root-alias');
    await symlink(root, alias);
    const linked = buildServer(pool, { pool, root: alias, managedRoot, indexer, secureCookie: false });
    try {
      const result = await preview([owner.id], linked);
      expect(codes(result)).toContain('legacy_unavailable');
      expect(result.projects[0].checkedFiles).toBe(0);
    } finally { await linked.close(); }
  });

  it('enforces exactly 1,000 indexed files and 2,000 inspected entries with explicit partial-preview blockers', async () => {
    const owner = await project();
    await pool.query(`INSERT INTO assets (project_id,relative_path,project_relative_path,name,kind,extension,size_bytes,mtime_ms)
      SELECT $1,$2||'/part-'||n||'.stl','part-'||n||'.stl','part-'||n||'.stl','mesh','.stl',1,0 FROM generate_series(1,1000) n`,
    [owner.id, owner.relativePath]);
    const atLimit = await preview([owner.id]);
    expect(atLimit.projects[0].files).toHaveLength(1000);
    expect(codes(atLimit)).not.toContain('file_limit');
    await pool.query(`INSERT INTO assets (project_id,relative_path,project_relative_path,name,kind,extension,size_bytes,mtime_ms)
      VALUES ($1,$2||'/extra.stl','extra.stl','extra.stl','mesh','.stl',1,0)`, [owner.id, owner.relativePath]);
    const overLimit = await preview([owner.id]);
    expect(codes(overLimit)).toContain('file_limit');
    expect(overLimit.projects[0].files).toEqual([]);
    const entries = await project(); await asset(entries, 'part.stl');
    for (let i = 1; i < 2000; i++) await writeFile(join(root, entries.relativePath, `._${i}`), '');
    const emptyManaged = join(managedRoot, 'empty-managed');
    await mkdir(emptyManaged);
    const isolated = buildServer(pool, { pool, root, managedRoot: emptyManaged, indexer, secureCookie: false });
    try {
      const exact = await preview([entries.id], isolated);
      expect(exact.projects[0].inspectionComplete).toBe(true);
      expect(exact.projects[0].checkedFiles).toBe(1);
      expect(codes(exact)).not.toContain('entry_limit');
      await writeFile(join(root, entries.relativePath, '._extra'), '');
      const extra = await preview([entries.id], isolated);
      expect(codes(extra)).toContain('entry_limit');
      expect(extra.projects[0].inspectionComplete).toBe(false);
    } finally { await isolated.close(); }
  }, 30000);

  it('keeps byte estimates exact above JavaScript safe integers and reports insufficient disk space', async () => {
    const owner = await project(); const file = await asset(owner);
    const size = '9223372036854775807';
    await pool.query('UPDATE assets SET size_bytes=$1 WHERE id=$2', [size, file.id]);
    await pool.query('UPDATE asset_versions SET size_bytes=$1 WHERE id=$2', [size, file.versionId]);
    const result = await preview([owner.id]);
    expect(result.additionalBytes).toBe(size);
    expect(result.projects[0].files[0].sizeBytes).toBe(size);
    expect(codes(result)).toContain('insufficient_space');
  });

  it('enforces 12 path components and the 8 MiB UTF-8 snapshot limit without saving oversized previews', async () => {
    const owner = await project();
    await asset(owner, `${Array.from({ length: 11 }, (_, i) => `d${i}`).join('/')}/part.stl`);
    const exact = await preview([owner.id]);
    expect(exact.projects[0].inspectionComplete).toBe(true);
    expect(exact.projects[0].checkedFiles).toBe(1);
    const deep = await project();
    await asset(deep, `${Array.from({ length: 12 }, (_, i) => `d${i}`).join('/')}/part.stl`);
    expect(codes(await preview([deep.id]))).toContain('destination_paths');
    const oversized = await project();
    await pool.query("UPDATE projects SET description=repeat('é',4*1024*1024) WHERE id=$1", [oversized.id]);
    const result = await server.inject({ method: 'POST', url: base, headers: headers(), payload: { projectIds: [oversized.id] } });
    expect(result.statusCode).toBe(413);
    expect(result.json().error).toContain('8 MiB');
    expect((await pool.query('SELECT 1 FROM library_reorganization_plans WHERE snapshot @> $1::jsonb',
      [JSON.stringify({ projects: [{ id: oversized.id }] })])).rowCount).toBe(0);
  }, 10000);

  it('refuses planning during scans without saving a success-shaped snapshot', async () => {
    const owner = await project();
    scanning = true;
    try {
      expect((await server.inject({ method: 'POST', url: base, headers: headers(), payload: { projectIds: [owner.id] } })).statusCode).toBe(409);
    } finally { scanning = false; }
    const saved = await pool.query('SELECT 1 FROM library_reorganization_plans WHERE snapshot @> $1::jsonb', [JSON.stringify({ projects: [{ id: owner.id }] })]);
    expect(saved.rowCount).toBe(0);
    let checks = 0;
    const racing = buildServer(pool, { pool, root, managedRoot, secureCookie: false, indexer: {
      ...indexer, getStatus: () => ({ running: ++checks > 1, lastScan: null }),
    } });
    try {
      const result = await racing.inject({ method: 'POST', url: base, headers: headers(), payload: { projectIds: [owner.id] } });
      expect(result.statusCode).toBe(409);
      expect(result.json().error).toContain('started during inspection');
      expect((await pool.query('SELECT 1 FROM library_reorganization_plans WHERE snapshot @> $1::jsonb',
        [JSON.stringify({ projects: [{ id: owner.id }] })])).rowCount).toBe(0);
    } finally { await racing.close(); }
  });

  it('paginates numerically ordered project IDs and treats search metacharacters literally', async () => {
    const owners = await Promise.all(Array.from({ length: 51 }, () => project()));
    const ids = owners.map((owner) => owner.id).sort((a, b) => BigInt(a) < BigInt(b) ? -1 : 1);
    const term = `${prefix} pagination`;
    await pool.query('UPDATE projects SET name=$1 WHERE id=ANY($2::bigint[])', [term, ids]);
    const first = (await server.inject({ url: `/library/management?q=${encodeURIComponent(term)}`, headers: headers() })).json<LibraryManagementResponse>();
    const second = (await server.inject({ url: `/library/management?q=${encodeURIComponent(term)}&page=2`, headers: headers() })).json<LibraryManagementResponse>();
    expect(first.total).toBe(51);
    expect(first.items.map((item) => item.id)).toEqual(ids.slice(0, 50));
    expect(second.items.map((item) => item.id)).toEqual(ids.slice(50));
    const literal = `${prefix}%_`;
    await pool.query('UPDATE projects SET name=$1 WHERE id=$2', [literal, ids[0]]);
    const searched = (await server.inject({ url: `/library/management?q=${encodeURIComponent(literal)}`, headers: headers() })).json<LibraryManagementResponse>();
    expect(searched.total).toBe(1);
    expect(searched.items[0].id).toBe(ids[0]);
  });
});
