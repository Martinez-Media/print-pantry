import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, readdir, rename, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { createDatabase, createPool, libraryMutationLock, runMigrations } from '@print-pantry/db';
import { createLibraryIndexer, read3mfGeometryFromHandle, read3mfThumbnailFromHandle } from '@print-pantry/indexer';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { hashPassword } from './auth.js';
import { fixtureZip } from './import-fixture.js';
import { buildServer } from './server.js';
import { createPreviewWorker } from './preview-worker.js';

const url = process.env.TEST_DATABASE_URL;
if (!url || new URL(url).pathname !== '/print_pantry_test') {
  throw new Error('TEST_DATABASE_URL must target an isolated print_pantry_test database');
}

const pool = createPool(url);
const token = randomUUID().slice(0, 8);
const rootName = `pantry-${token}`;
const username = `operator-${token}`;
const requesterName = `requester-${token}`;
const restrictedName = `restricted-${token}`;
const scanIds: string[] = [];
let root: string;
let outside: string;
let intake: string;
let server: ReturnType<typeof buildServer>;
let indexer: ReturnType<typeof createLibraryIndexer>;
let operatorCookie: string;
let requesterCookie: string;
let restrictedCookie: string;
let projectId: string;
let assetId: string;
let versionId: string;

async function scanLibrary() {
  await pool.query("UPDATE projects SET storage_kind='legacy' WHERE relative_path LIKE $1", [`${rootName}/%`]);
  await pool.query("UPDATE assets SET storage_kind='legacy' WHERE project_id IN (SELECT id FROM projects WHERE relative_path LIKE $1)", [`${rootName}/%`]);
  const result = await indexer.rescan();
  await pool.query("UPDATE projects SET storage_kind='managed' WHERE relative_path LIKE $1", [`${rootName}/%`]);
  await pool.query("UPDATE assets SET storage_kind='managed' WHERE project_id IN (SELECT id FROM projects WHERE relative_path LIKE $1)", [`${rootName}/%`]);
  scanIds.push(result.id);
  return result;
}

async function login(name: string): Promise<string> {
  const result = await server.inject({
    method: 'POST', url: '/auth/login', payload: { username: name, password: 'a synthetic test passphrase' },
  });
  expect(result.statusCode).toBe(200);
  return result.headers['set-cookie']!.toString().split(';')[0];
}

beforeAll(async () => {
  await runMigrations(url);
  root = await mkdtemp(path.join(process.cwd(), '.print-pantry-api-'));
  outside = await mkdtemp(path.join(process.cwd(), '.print-pantry-outside-'));
  intake = await mkdtemp(path.join(process.cwd(), '.print-pantry-intake-'));
  const projectFolder = path.join(root, rootName, 'Gadgets', 'Desk Lamp');
  await mkdir(path.join(projectFolder, 'files'), { recursive: true });
  await writeFile(path.join(projectFolder, 'files', 'part 02.stl'),
    'solid lamp\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid lamp');
  await writeFile(path.join(projectFolder, 'files', 'part 10.stl'),
    'solid lamp\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 2 0 0\nvertex 0 2 0\nendloop\nendfacet\nendsolid lamp');
  await sharp({ create: { width: 800, height: 640, channels: 3, background: '#458844' } })
    .withExif({ IFD0: { ImageDescription: 'Private synthetic image metadata' } }).png()
    .toFile(path.join(projectFolder, 'cover.png'));
  const plate = await sharp({ create: { width: 800, height: 640, channels: 3, background: '#884488' } })
    .withExif({ IFD0: { ImageDescription: 'Private plate metadata' } }).jpeg().toBuffer();
  await writeFile(path.join(projectFolder, 'files', 'slicer.3mf'), fixtureZip([
    { name: '[Content_Types].xml', bytes: Buffer.from('<Types/>') },
    { name: '3D/3dmodel.model', bytes: Buffer.from(`<model><resources><object id="1"><mesh><vertices>
      <vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vertex x="0" y="1" z="0"/>
      </vertices><triangles><triangle v1="0" v2="1" v3="2" paint_color="481"/></triangles></mesh></object></resources>
      <build><item objectid="1"/></build></model>`) },
    { name: 'Metadata/project_settings.config', bytes: Buffer.from('{"filament_colour":["#000000","#F03045"]}') },
    { name: 'Metadata/plate_1.jpg', bytes: plate, compressed: true },
  ]));
  await writeFile(path.join(outside, 'private.stl'), 'outside the library');
  indexer = createLibraryIndexer({ db: createDatabase(pool), root, hashConcurrency: 2 });
  const scan = await scanLibrary();
  expect(scan.status).toBe('succeeded');
  const passwordHash = await hashPassword('a synthetic test passphrase');
  await pool.query(
    `INSERT INTO users (username, password_hash, role, can_access_source_files) VALUES
     ($1, $4, 'operator', DEFAULT), ($2, $4, 'requester', true), ($3, $4, 'requester', DEFAULT)`,
    [username, requesterName, restrictedName, passwordHash],
  );
  server = buildServer(pool, {
    pool, root, indexer, read3mfThumbnail: read3mfThumbnailFromHandle, read3mfGeometry: read3mfGeometryFromHandle, secureCookie: false,
    managedRoot: root, managedClientMountPrefix: '/Volumes/Synthetic Library',
    importStorage: { managedRoot: root, intakeRoot: intake },
  });
  operatorCookie = await login(username);
  requesterCookie = await login(requesterName);
  restrictedCookie = await login(restrictedName);
});

afterAll(async () => {
  try {
    if (server) await server.close();
    const names = [username, requesterName, restrictedName];
    await pool.query('DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE username = ANY($1))', [names]);
    await pool.query('DELETE FROM users WHERE username = ANY($1)', [names]);
    await pool.query('DELETE FROM project_boundary_overrides WHERE relative_path = $1 OR relative_path LIKE $2',
      [rootName, `${rootName}/%`]);
    const projects = await pool.query<{ id: string }>(
      'SELECT id FROM projects WHERE relative_path LIKE $1', [`${rootName}/%`]);
    const ids = projects.rows.map(({ id }) => id);
    if (ids.length) {
      await pool.query('UPDATE assets SET current_version_id = NULL WHERE project_id = ANY($1::bigint[])', [ids]);
      await pool.query(
        'DELETE FROM asset_versions WHERE asset_id IN (SELECT id FROM assets WHERE project_id = ANY($1::bigint[]))',
        [ids],
      );
      await pool.query('DELETE FROM assets WHERE project_id = ANY($1::bigint[])', [ids]);
      await pool.query('DELETE FROM projects WHERE id = ANY($1::bigint[])', [ids]);
    }
    const categories = await pool.query<{ id: string }>(
      'SELECT id FROM categories WHERE relative_path = $1 OR relative_path LIKE $2 ORDER BY length(relative_path) DESC',
      [rootName, `${rootName}/%`],
    );
    for (const category of categories.rows) {
      await pool.query('DELETE FROM categories WHERE id = $1', [category.id]);
    }
    if (scanIds.length) {
      await pool.query('DELETE FROM scan_errors WHERE run_id = ANY($1::uuid[])', [scanIds]);
      await pool.query('DELETE FROM scan_runs WHERE id = ANY($1::uuid[])', [scanIds]);
    }
  } finally {
    await pool.end();
    if (root) await rm(root, { recursive: true, force: true });
    if (outside) await rm(outside, { recursive: true, force: true });
    if (intake) await rm(intake, { recursive: true, force: true });
  }
});

describe('authenticated catalog and local files', () => {
  it('searches both titles in either language and uses the selected name for fulfillment', async () => {
    const original = 'Lámpara M3';
    const alias = 'Desk Light M3';
    const path = `${rootName}/lampara`;
    const { id } = (await pool.query("INSERT INTO projects (name,relative_path,storage_kind) VALUES ($1,$2,'managed') RETURNING id", [original, path])).rows[0];
    const url = `/catalog/projects/${id}`;
    const headers = { cookie: requesterCookie };
    const edit = async (englishTitle: string | null, cookie = operatorCookie) => {
      const { metadataVersion } = (await server.inject({ url, headers: { cookie: operatorCookie } })).json().project;
      return server.inject({ method: 'PATCH', url, headers: { cookie }, payload: { englishTitle, metadataVersion } });
    };
    try {
      vi.stubEnv('DISPLAY_LANGUAGE', undefined);
      expect((await server.inject({ url, headers })).json().project).toMatchObject({ name: original, englishTitle: null });
      expect((await edit(alias, requesterCookie)).statusCode).toBe(403);
      expect((await edit(alias)).json().project).toMatchObject({ name: alias, originalName: original });
      const input = { projectId: id, quantity: 1, preference: { kind: 'operator' } };
      const fulfillment = await server.inject({ method: 'POST', url: '/fulfillments', headers, payload: { ...input, submissionKey: randomUUID() } });
      expect(fulfillment.json().submission).toMatchObject({ projectName: alias });
      for (const language of ['en', 'original']) {
        vi.stubEnv('DISPLAY_LANGUAGE', language);
        for (const term of [original, alias]) {
          const page = await server.inject({ url: `/catalog/projects?q=${encodeURIComponent(term)}`, headers });
          expect(page.json().items).toContainEqual(expect.objectContaining({ id, name: language === 'en' ? alias : original, originalName: original, englishTitle: alias }));
        }
      }
      vi.stubEnv('DISPLAY_LANGUAGE', 'en');
      expect((await edit(null)).json().project).toMatchObject({ name: original, englishTitle: null });
    } finally {
      vi.unstubAllEnvs();
      await pool.query('DELETE FROM import_submissions WHERE project_id=$1', [id]);
      await pool.query('DELETE FROM projects WHERE id=$1', [id]);
    }
  });
  it('lets a restricted household member request an approved option or defer to the operator', async () => {
    const headers = { cookie: restrictedCookie };
    const page = (await server.inject({ url: `/catalog/projects?category=${rootName}`, headers })).json();
    const id = page.items[0].id;
    const detail = (await server.inject({ url: `/catalog/projects/${id}`, headers })).json();
    const mesh = detail.project.files.find((file: { fileType: string }) => file.fileType === 'mesh');
    const selected = [{ assetId: mesh.id, versionId: mesh.versionId, count: 1 }];
    const input = { projectId: id, quantity: 1, preference: { kind: 'operator' } };
    const submit = (payload: object) => server.inject({ method: 'POST', url: '/requests', headers, payload });
    try {
      expect((await submit({ ...input, selected })).statusCode).toBe(403);
      const model = { id: mesh.id, printVersion: mesh.printVersion };
      const url = `/catalog/assets/${mesh.id}/print-preview?versionId=${mesh.printVersion}`;
      const preview = await server.inject({ url, headers });
      expect(preview.statusCode, preview.body.slice(0, 90)).toBe(200);
      expect(Object.keys(preview.json()).sort()).toEqual(['mask', 'palette', 'view']);
      expect(preview.json().palette[0]).toMatchObject({ label: 'Color 1' });
      expect((await sharp(Buffer.from(preview.json().mask, 'base64')).metadata()).width).toBe(640);
      expect((await server.inject({ url: url.replace(mesh.printVersion, randomUUID()), headers })).statusCode).toBe(410);
      const modelColors = [{ assetId: mesh.id, versionId: mesh.versionId, slot: 0, kind: 'original' }];
      const print = await submit({ ...input, model, modelColors, detail: 'fine' });
      expect(print.statusCode, print.body).toBe(201);
      expect(print.json().request).toMatchObject({ selected: [], detail: 'fine', requestedColors: [
        { label: 'Color 1', hex: preview.json().palette[0].hex, special: false },
      ] });
      expect(print.body).not.toContain(mesh.versionId);
      expect((await submit({ ...input, model: { ...model, printVersion: randomUUID() } })).statusCode).toBe(410);
      const option = (await pool.query<{ id: string }>(
        'INSERT INTO print_options (project_id,name,is_default,selected,variant_note) VALUES ($1,$2,true,$3,$4) RETURNING id',
        [id, 'Standard set', JSON.stringify(selected), 'Private option note'],
      )).rows[0];
      const options = await server.inject({ url: `/projects/${id}/print-options`, headers });
      expect(options.json().items).toEqual([expect.objectContaining({
        id: option.id, selected: [], variantNote: null, version: expect.any(String),
      })]);
      const choice = { optionId: option.id, optionVersion: options.json().items[0].version };
      expect((await submit({ ...input, ...choice, selected })).statusCode).toBe(403);
      await pool.query('UPDATE projects SET english_title=$2 WHERE id=$1', [id, 'Reviewed title']);
      const reordered = (await server.inject({ url: `/catalog/projects?category=${rootName}`, headers })).json();
      expect(reordered.total).toBe(page.total);
      expect(reordered.snapshot).not.toBe(page.snapshot);
      const response = await submit({ ...input, ...choice });
      expect(response.statusCode).toBe(201);
      const requestId = response.json().request.id;
      expect(response.json().request).toMatchObject({ selected: [], variantNote: null, projectName: 'Reviewed title' });
      await pool.query('UPDATE projects SET english_title=NULL WHERE id=$1', [id]);
      await pool.query('UPDATE print_request_history SET note = $2 WHERE request_id = $1',
        [requestId, 'Private operator note']);
      expect((await server.inject({ url: `/requests/${requestId}`, headers })).json().request).toMatchObject({
        selected: [], projectName: 'Reviewed title', history: [expect.objectContaining({ note: null })],
      });
      expect((await server.inject({ url: `/requests/${requestId}`, headers: { cookie: requesterCookie } })).statusCode).toBe(404);
      const pending = await server.inject({ method: 'POST', url: '/fulfillments', headers,
        payload: { ...input, submissionKey: randomUUID() } });
      expect(pending.statusCode).toBe(201);
      const fulfillmentId = pending.json().submission.id;
      expect((await server.inject({ url: '/fulfillments', headers })).json().items)
        .toEqual(expect.arrayContaining([expect.objectContaining({ id: fulfillmentId })]));
      expect((await server.inject({ url: '/fulfillments', headers: { cookie: requesterCookie } })).json().items)
        .not.toEqual(expect.arrayContaining([expect.objectContaining({ id: fulfillmentId })]));
    } finally {
      await pool.query('DELETE FROM print_request_history WHERE request_id IN (SELECT id FROM print_requests WHERE project_id=$1)', [id]);
      await pool.query('DELETE FROM print_request_files WHERE request_id IN (SELECT id FROM print_requests WHERE project_id=$1)', [id]);
      await pool.query('DELETE FROM print_requests WHERE project_id=$1', [id]);
      await pool.query('DELETE FROM import_submissions WHERE project_id=$1', [id]);
      await pool.query('DELETE FROM print_options WHERE project_id=$1', [id]);
    }
  });

  it('reports writable storage separately without recreating a missing root or leaking paths', async () => {
    const headers = { cookie: operatorCookie };
    expect((await server.inject('/storage-health')).statusCode).toBe(401);
    expect((await server.inject({ url: '/storage-health', headers: { cookie: restrictedCookie } })).statusCode).toBe(403);
    const ready = await server.inject({ url: '/storage-health', headers });
    expect(ready.statusCode).toBe(200);
    expect(ready.json().roots).toEqual({ intake: 'ready', managed: 'ready', legacy: 'ready' });
    await rename(intake, `${intake}-offline`);
    try {
      const unavailable = await server.inject({ url: '/storage-health', headers });
      expect(unavailable.statusCode).toBe(503);
      expect(unavailable.json()).toEqual({
        status: 'unavailable', roots: { intake: 'unavailable', managed: 'ready', legacy: 'ready' },
      });
      await expect(stat(intake)).rejects.toMatchObject({ code: 'ENOENT' });
      expect((await server.inject('/health')).statusCode).toBe(200);
      expect((await server.inject('/ready')).statusCode).toBe(200);
    } finally {
      await rename(`${intake}-offline`, intake);
    }
  });

  it('allows static previews but never exposes source links, paths, geometry, or project notes to restricted users', async () => {
    const headers = { cookie: restrictedCookie };
    const term = `privateoperatornote${token}`;
    const page = (await server.inject({ url: `/catalog/projects?category=${rootName}`, headers })).json();
    expect(page.items[0].clientPath).toBeNull();
    const id = page.items[0].id;
    await pool.query('UPDATE projects SET notes = $2 WHERE id = $1', [id, term]);
    const stalePlate = await pool.query<{ id: string }>(
      `UPDATE asset_versions SET validation_error = 'Stale embedded thumbnail validation'
       WHERE id = (SELECT current_version_id FROM assets WHERE project_id = $1 AND name = 'slicer.3mf') RETURNING id`, [id],
    );
    expect(stalePlate.rowCount).toBe(1);
    await pool.query(`UPDATE projects SET preview_asset_id =
      (SELECT id FROM assets WHERE project_id = $1 AND name = 'slicer.3mf') WHERE id = $1`, [id]);
    try {
      const detail = await server.inject({ url: `/catalog/projects/${id}`, headers });
      expect(detail.statusCode).toBe(200);
      expect(detail.headers['cache-control']).toBe('private, no-store');
      const project = detail.json().project;
      expect(project).toMatchObject({ notes: null, clientPath: null });
      const part = project.files.find((file: { name: string }) => file.name === 'part 02.stl');
      expect(part).toMatchObject({
        clientPath: null, relativePath: null, downloadUrl: null, geometryUrl: null, variant: null,
      });
      expect((await server.inject({ url: part.previewUrl.replace('/api/', '/'), headers })).statusCode).toBe(200);
      const imageUrl = `/catalog/projects/${id}/preview`;
      const restrictedImage = await server.inject({ url: imageUrl, headers });
      const originalImage = await server.inject({ url: imageUrl, headers: { cookie: requesterCookie } });
      expect(restrictedImage.statusCode).toBe(200);
      expect(await sharp(restrictedImage.rawPayload).metadata()).toMatchObject({ width: 640, height: 512 });
      expect((await sharp(restrictedImage.rawPayload).metadata()).exif).toBeUndefined();
      expect((await sharp(originalImage.rawPayload).metadata()).exif).toBeDefined();
      const slicer = project.files.find((file: { name: string }) => file.name === 'slicer.3mf');
      expect(slicer).toMatchObject({ downloadUrl: null, geometryUrl: null, previewUrl: expect.any(String) });
      const plateUrl = slicer.previewUrl.replace('/api/', '/');
      const restrictedPlate = await server.inject({ url: plateUrl, headers });
      expect(restrictedPlate.statusCode).toBe(200);
      expect(restrictedPlate.headers['content-type']).toBe('image/png');
      expect(await sharp(restrictedPlate.rawPayload).metadata()).toMatchObject({ width: 640, height: 512 });
      expect((await sharp(restrictedPlate.rawPayload).metadata()).exif).toBeUndefined();
      const sourceHeaders = { cookie: operatorCookie };
      const sourcePlate = await server.inject({ url: plateUrl, headers: sourceHeaders });
      expect(sourcePlate.statusCode).toBe(200);
      expect(sourcePlate.headers['content-type']).toBe('image/jpeg');
      expect((await sharp(sourcePlate.rawPayload).metadata()).exif).toBeDefined();
      const geometryUrl = `/catalog/assets/${slicer.id}/geometry`;
      const accept = 'application/vnd.print-pantry.mesh-colors';
      expect((await server.inject({ url: geometryUrl, headers: { ...headers, accept } })).statusCode).toBe(403);
      const colored = await server.inject({ url: geometryUrl, headers: { ...sourceHeaders, accept, 'accept-encoding': 'gzip' } });
      expect(colored.headers['content-type']).toBe(accept);
      const bytes = gunzipSync(colored.rawPayload);
      const offset = 4 + bytes.readUInt32LE();
      expect(JSON.parse(bytes.subarray(4, offset).toString()).palette).toEqual([
        { label: 'Filament 2', hex: '#F03045', filament: 2 }, { label: 'Filament 1', hex: '#000000', filament: 1 },
      ]);
      expect([...bytes.subarray(offset, offset + 2)]).toEqual([0, 1]);
      expect(bytes.length - offset).toBe(2 * 73);
      expect((await server.inject({ url: geometryUrl, headers })).statusCode).toBe(403);
      expect((await server.inject({ url: geometryUrl, headers: sourceHeaders })).json()).toEqual({
        triangles: [[[0, 0, 0], [1, 0, 0], [0, 1, 0]]], sampled: false,
      });
      for (const action of ['download', 'geometry']) {
        expect((await server.inject({ url: `/catalog/assets/${part.id}/${action}`, headers })).statusCode).toBe(403);
      }
      expect((await server.inject({ url: `/catalog/projects?q=${term}`, headers })).json().total).toBe(0);
      expect((await server.inject({ url: `/catalog/projects?q=${term}`, headers: { cookie: operatorCookie } })).json().total).toBe(1);
    } finally {
      await pool.query('UPDATE asset_versions SET validation_error = NULL WHERE id = $1', [stalePlate.rows[0].id]);
      await pool.query(`UPDATE projects SET notes = NULL, preview_asset_id =
        (SELECT id FROM assets WHERE project_id = $1 AND name = 'cover.png') WHERE id = $1`, [id]);
    }
  });

  it('denies unauthenticated reads and requester-only operator actions', async () => {
    expect((await server.inject('/catalog/projects')).statusCode).toBe(401);
    expect((await server.inject('/library/legacy-scan')).statusCode).toBe(401);
    expect((await server.inject({ method: 'POST', url: '/library/legacy-scan' })).statusCode).toBe(401);
    expect((await server.inject({
      method: 'POST', url: '/library/legacy-scan', headers: { cookie: requesterCookie },
    })).statusCode).toBe(403);
  });

  it('shows a live remote scan instead of cached success and recovers it only after the worker exits', async () => {
    const id = randomUUID();
    scanIds.push(id);
    const worker = await pool.connect();
    const url = '/library/legacy-scan';
    const headers = { cookie: operatorCookie };
    const status = async () => (await server.inject({ url, headers })).json().scan;
    try {
      await worker.query('SELECT pg_advisory_lock($1)', [libraryMutationLock]);
      await worker.query("INSERT INTO scan_runs (id,status) VALUES ($1,'running')", [id]);
      expect(await status()).toMatchObject({ state: 'running', lastError: null, lastScan: { id } });
      expect((await server.inject({ url, method: 'POST', headers })).statusCode).toBe(409);
    } finally { worker.release(true); }
    await expect.poll(status).toMatchObject({
      state: 'failed', lastError: expect.stringContaining('interrupted'), lastScan: { id, status: 'failed' },
      errors: [expect.objectContaining({ code: 'SCAN_INTERRUPTED' })],
    });
  });

  it('reconciles an abandoned scan at startup without starting a new scan', async () => {
    const id = randomUUID();
    scanIds.push(id);
    await pool.query("INSERT INTO scan_runs (id,status) VALUES ($1,'running')", [id]);
    const rescan = vi.fn(indexer.rescan);
    const restarted = buildServer(pool, { pool, root, secureCookie: false, indexer: { ...indexer, rescan } });
    try {
      await restarted.ready();
      expect((await pool.query('SELECT status FROM scan_runs WHERE id=$1', [id])).rows[0].status).toBe('failed');
      expect(rescan).not.toHaveBeenCalled();
    } finally { await restarted.close(); }
  });

  it('waits for an accepted scan before closing the API', async () => {
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const configured = buildServer(pool, { pool, root, secureCookie: false, indexer: {
      ...indexer, rescan: async () => { await pending; return indexer.getStatus().lastScan!; },
    } });
    let closingStarted!: () => void;
    const closing = new Promise<void>(resolve => { closingStarted = resolve; });
    configured.addHook('onClose', async () => { closingStarted(); });
    const closed = vi.fn();
    try {
      const response = await configured.inject({ url: '/library/legacy-scan', method: 'POST', headers: { cookie: operatorCookie } });
      expect(response.statusCode).toBe(202);
      const done = configured.close().then(closed);
      await closing;
      await new Promise(resolve => setImmediate(resolve));
      expect(closed).not.toHaveBeenCalled();
      finish();
      await done;
      expect(closed).toHaveBeenCalledOnce();
    } finally { finish(); await configured.close(); }
  });

  it('searches and paginates grouped projects, preserving file order and client paths', async () => {
    const response = await server.inject({
      method: 'GET', url: '/catalog/projects?q=part&category=' + rootName +
        '&fileType=mesh&page=1&pageSize=1', headers: { cookie: requesterCookie },
    });
    expect(response.statusCode).toBe(200);
    const page = response.json();
    expect(page).not.toHaveProperty('scan');
    expect(page.total).toBe(1);
    expect(page.items).toHaveLength(1);
    expect(page.items[0].name).toBe('Desk Lamp');
    expect(page.items[0].clientPath).toContain('/Volumes/Synthetic Library/');
    projectId = page.items[0].id;

    const detail = await server.inject({
      method: 'GET', url: `/catalog/projects/${projectId}`, headers: { cookie: requesterCookie },
    });
    expect(detail.statusCode).toBe(200);
    const project = detail.json().project;
    expect(project.metadataVersion).toBeNull();
    expect(project.isBoundary).toBe(false);
    expect(project.files.map((file: { name: string }) => file.name))
      .toEqual(['cover.png', 'part 02.stl', 'part 10.stl', 'slicer.3mf']);
    const part = project.files.find((file: { name: string }) => file.name === 'part 02.stl');
    expect(part.relativePath).toBe('files/part 02.stl');
    expect(part.clientPath).toContain('files/part 02.stl');
    assetId = part.id;
    versionId = part.versionId;
    expect(versionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(part.downloadUrl).toBe(`/api/catalog/assets/${assetId}/download?versionId=${versionId}`);
    expect((await server.inject({
      method: 'GET', url: `/catalog/assets/${assetId}/download`,
    })).statusCode).toBe(401);
    const traversal = await server.inject({
      method: 'GET', url: '/catalog/assets/%2e%2e/download', headers: { cookie: requesterCookie },
    });
    expect(traversal.statusCode).not.toBe(200);
    const download = await server.inject({
      method: 'GET', url: `/catalog/assets/${assetId}/download?versionId=${versionId}`,
      headers: { cookie: requesterCookie },
    });
    expect(download.statusCode).toBe(200);
    expect(download.body).toContain('solid lamp');
    const preview = await server.inject({
      method: 'GET', url: `/catalog/assets/${assetId}/preview`, headers: { cookie: requesterCookie },
    });
    expect(preview.statusCode).toBe(200);
    expect(preview.headers['content-type']).toBe('image/webp');
    expect(await sharp(preview.rawPayload).metadata()).toMatchObject({ width: 960, height: 960 });
    const geometry = await server.inject({
      method: 'GET', url: `/catalog/assets/${assetId}/geometry`, headers: { cookie: requesterCookie },
    });
    expect(geometry.statusCode).toBe(200);
    expect(geometry.json().triangles).toHaveLength(1);
    const compressed = await server.inject({
      url: `/catalog/assets/${assetId}/geometry`, headers: { cookie: operatorCookie, 'accept-encoding': 'gzip, br' },
    });
    expect(compressed.headers['content-encoding']).toBe('gzip');
    expect(JSON.parse(gunzipSync(compressed.rawPayload).toString())).toEqual(geometry.json());
    const identity = await server.inject({
      url: `/catalog/assets/${assetId}/geometry`, headers: { cookie: operatorCookie, 'accept-encoding': 'gzip;q=0' },
    });
    expect(identity.headers['content-encoding']).toBeUndefined();
    expect(identity.json()).toEqual(geometry.json());
    const accept = 'application/vnd.print-pantry.mesh';
    const packed = await server.inject({
      url: `/catalog/assets/${assetId}/geometry`, headers: { cookie: operatorCookie, accept, 'accept-encoding': 'gzip' },
    });
    expect(packed.headers['content-type']).toBe(accept);
    expect(packed.headers['x-mesh-sampled']).toBe('0');
    const payload = gunzipSync(packed.rawPayload);
    expect(payload.length).toBe(9 * 8);
    expect(Array.from({ length: 9 }, (_, i) => payload.readDoubleLE(i * 8))).toEqual(geometry.json().triangles.flat(2));
    expect((await server.inject({
      url: `/catalog/assets/${assetId}/geometry`, headers: { cookie: restrictedCookie, accept, 'accept-encoding': 'gzip' },
    })).statusCode).toBe(403);
    expect((await server.inject({
      method: 'GET', url: `/catalog/assets/${assetId}/geometry`,
    })).statusCode).toBe(401);
    const projectPreview = await server.inject({
      method: 'GET', url: `/catalog/projects/${projectId}/preview`, headers: { cookie: requesterCookie },
    });
    expect(projectPreview.statusCode).toBe(200);
    expect(projectPreview.headers['content-type']).toContain('image/png');
  });

  it('keeps the full search inventory beyond the last page and never searches hidden path terms', async () => {
    const label = `published${token}`;
    const folder = `private${token}`;
    const { rows: [part] } = await pool.query(
      `SELECT id, current_version_id, project_relative_path FROM assets
       WHERE relative_path = $1`, [`${rootName}/Gadgets/Desk Lamp/files/part 02.stl`],
    );
    const search = async (q: string, cookie: string, page = 1) => {
      const response = await server.inject({
        url: `/catalog/projects?q=${encodeURIComponent(q)}&category=${rootName}&fileType=mesh&pageSize=1&page=${page}`,
        headers: { cookie },
      });
      expect(response.statusCode).toBe(200);
      return response.json();
    };
    try {
      await pool.query('UPDATE asset_versions SET display_name=$2 WHERE id=$1', [part.current_version_id, label]);
      await pool.query('UPDATE assets SET project_relative_path=$2 WHERE id=$1', [part.id, `${folder} folder/part 02.stl`]);
      const first = await search(`part ${label}`, restrictedCookie);
      expect(first).toMatchObject({ total: 1, items: [{ name: 'Desk Lamp', clientPath: null }] });
      expect(first.categories).toContain(rootName);
      expect(await search(`part ${label}`, restrictedCookie, 2)).toMatchObject({
        total: 1, snapshot: first.snapshot, categories: first.categories, items: [], page: 2,
      });
      expect(await search(`${label} ${folder}`, restrictedCookie)).toMatchObject({
        total: 0, snapshot: '0', categories: first.categories, items: [],
      });
      expect(await search(`part ${label} ${folder}`, requesterCookie)).toMatchObject({ total: 1 });
    } finally {
      await pool.query('UPDATE asset_versions SET display_name=NULL WHERE id=$1', [part.current_version_id]);
      await pool.query('UPDATE assets SET project_relative_path=$2 WHERE id=$1', [part.id, part.project_relative_path]);
    }
  });

  it('does not download substituted bytes when size and mtime match the selected version', async () => {
    const file = path.join(root, rootName, 'Gadgets', 'Desk Lamp', 'files', 'part 02.stl');
    const original = await readFile(file, 'utf8');
    const before = await stat(file);
    const replacement = original.replace('vertex 1 0 0', 'vertex 9 0 0');
    expect(replacement).not.toBe(original);
    expect(replacement.length).toBe(original.length);
    try {
      await writeFile(file, replacement);
      await utimes(file, before.atimeMs / 1000, before.mtimeMs / 1000);
      const refreshed = await server.inject({
        url: `/catalog/assets/${assetId}/geometry`, headers: { cookie: operatorCookie },
      });
      expect(refreshed.json().triangles[0][1][0]).toBe(9);
      for (const query of ['', `?versionId=${versionId}`]) {
        const download = await server.inject({
          method: 'GET', url: `/catalog/assets/${assetId}/download${query}`,
          headers: { cookie: requesterCookie },
        });
        expect(download.statusCode).toBe(409);
        expect(download.json().error).toContain('content changed');
      }
    } finally {
      await writeFile(file, original);
      await utimes(file, before.atimeMs / 1000, before.mtimeMs / 1000);
    }
  });

  it('enforces operator mutations and preserves metadata and version identity', async () => {
    const url = `/catalog/projects/${projectId}`;
    const { metadataVersion } = (await server.inject({ url, headers: { cookie: operatorCookie } })).json().project;
    expect((await server.inject({
      method: 'PATCH', url, headers: { cookie: requesterCookie },
      payload: { metadataVersion, description: 'Authored text' },
    })).statusCode).toBe(403);
    expect((await server.inject({
      method: 'PUT', url: '/library/legacy-boundaries', headers: { cookie: requesterCookie },
      payload: { projectId, isBoundary: true },
    })).statusCode).toBe(403);
    expect((await server.inject({
      method: 'PATCH', url, headers: { cookie: operatorCookie },
      payload: { metadataVersion, sourceUrl: 'javascript:alert(1)' },
    })).statusCode).toBe(400);
    expect((await server.inject({
      method: 'PATCH', url, headers: { cookie: operatorCookie },
      payload: { metadataVersion, sourceUrl: 'https://username:password@example.org/model' },
    })).statusCode).toBe(400);
    expect((await server.inject({
      method: 'PATCH', url, headers: { cookie: operatorCookie },
      payload: { metadataVersion, description: 'Authored text', tags: ['test'], sourceUrl: 'https://example.org/model' },
    })).statusCode).toBe(200);
    const scan = await scanLibrary();
    expect(scan.hashedFiles).toBe(0);
    const detail = await server.inject({ method: 'GET', url, headers: { cookie: operatorCookie } });
    expect(detail.json().project.description).toBe('Authored text');
    expect(detail.json().project.tags).toEqual(['test']);
    expect(detail.json().project.sourceUrl).toBe('https://example.org/model');
    const part = detail.json().project.files.find((file: { name: string }) => file.name === 'part 02.stl');
    expect(part.id).toBe(assetId);
    expect(part.versionId).toBe(versionId);
    await pool.query("UPDATE projects SET storage_kind='legacy' WHERE id=$1", [projectId]);
    expect((await server.inject({
      method: 'PUT', url: '/library/legacy-boundaries', headers: { cookie: operatorCookie },
      payload: { projectId, isBoundary: true },
    })).statusCode).toBe(200);
    expect((await server.inject({ method: 'GET', url, headers: { cookie: operatorCookie } })).statusCode).toBe(404);
    expect((await pool.query('SELECT * FROM project_boundary_overrides WHERE relative_path=(SELECT relative_path FROM projects WHERE id=$1)', [projectId])).rowCount).toBe(1);
    expect((await server.inject({
      method: 'PUT', url: '/library/legacy-boundaries', headers: { cookie: operatorCookie },
      payload: { projectId, isBoundary: false },
    })).statusCode).toBe(200);
    await pool.query("UPDATE projects SET storage_kind='managed' WHERE id=$1", [projectId]);
    expect((await server.inject({ method: 'GET', url, headers: { cookie: operatorCookie } }))
      .json().project.isBoundary).toBe(false);
  });

  it('rejects unversioned edits and accepts only one writer per metadata snapshot', async () => {
    const { id } = (await pool.query(`INSERT INTO projects (name,relative_path,storage_kind,notes)
      VALUES ('Two editors',$1,'managed','Private notes') RETURNING id`, [`${rootName}/two-editors`])).rows[0];
    const url = `/catalog/projects/${id}`;
    const headers = { cookie: operatorCookie };
    const read = async () => (await server.inject({ url, headers })).json().project;
    const patch = (payload: object) => server.inject({ url, headers, method: 'PATCH', payload });
    try {
      const { metadataVersion } = await read();
      expect((await patch({ notes: 'No version' })).statusCode).toBe(400);
      expect((await patch({ metadataVersion })).statusCode).toBe(400);
      const editors = ['First', 'Second'];
      const responses = await Promise.all(editors.map(designer => patch({ designer, metadataVersion })));
      expect(responses.map(r => r.statusCode).sort()).toEqual([200, 409]);
      const designer = editors[responses.findIndex(r => r.statusCode === 200)];
      expect((await patch({ metadataVersion, notes: 'Stale retry' })).statusCode).toBe(409);
      const current = await read();
      expect(current).toMatchObject({ designer, notes: 'Private notes' });
      expect(current.metadataVersion).not.toBe(metadataVersion);
      const saved = await patch({ metadataVersion: current.metadataVersion, notes: null });
      expect(saved.statusCode).toBe(200);
      expect(await read()).toMatchObject({ designer, notes: null, metadataVersion: saved.json().project.metadataVersion });
    } finally { await pool.query('DELETE FROM projects WHERE id=$1', [id]); }
  });

  it('falls back to a valid mesh when a preferred cover image becomes malformed', async () => {
    const cover = path.join(root, rootName, 'Gadgets', 'Desk Lamp', 'cover.png');
    const valid = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO9ZlHkAAAAASUVORK5CYII=',
      'base64',
    );
    await writeFile(cover, 'not a PNG');
    expect((await scanLibrary()).status).toBe('partial');
    const preview = await server.inject({
      method: 'GET', url: `/catalog/projects/${projectId}/preview`, headers: { cookie: requesterCookie },
    });
    expect(preview.statusCode).toBe(200);
    expect(preview.headers['content-type']).toBe('image/webp');
    await writeFile(cover, valid);
    expect((await scanLibrary()).status).toBe('succeeded');
  });

  it('skips oversized covers without hiding downloads, and retries only render failures for project posters', async () => {
    const relativePath = `${rootName}/Gadgets/Desk Lamp/cover.png`;
    const cover = path.join(root, relativePath);
    const original = await readFile(cover);
    const headers = { cookie: requesterCookie };
    const { rows: [asset] } = await pool.query('SELECT project_id FROM assets WHERE relative_path=$1', [relativePath]);
    const url = `/catalog/projects/${asset.project_id}`;
    const photo = async () => (await server.inject({ url, headers })).json().project.files
      .find((file: { name: string }) => file.name === 'cover.png');
    const read = (url: string, cookie = requesterCookie) => server.inject({ url, headers: { cookie } });
    const limit = 8 * 1024 * 1024;
    try {
      await writeFile(cover, Buffer.concat([original, Buffer.alloc(limit + 1 - original.length)]));
      expect((await scanLibrary()).status).toBe('succeeded');
      const large = await photo();
      expect(large).toMatchObject({ available: true, size: limit + 1, previewUrl: null, downloadUrl: expect.any(String) });
      expect((await read(`/catalog/assets/${large.id}/preview`)).statusCode).toBe(422);
      expect((await read(large.downloadUrl.replace('/api/', '/'))).rawPayload.length).toBe(limit + 1);
      expect((await read(`${url}/preview`)).headers['content-type']).toBe('image/webp');
      await pool.query("UPDATE assets SET retired_at=now() WHERE project_id=$1 AND kind='mesh'", [asset.project_id]);
      try {
        expect((await read(url)).json().project.previewUrl).toBeNull();
        expect((await read(`${url}/preview`)).statusCode).toBe(404);
      } finally {
        await pool.query("UPDATE assets SET retired_at=NULL WHERE project_id=$1 AND kind='mesh'", [asset.project_id]);
      }

      // The scanner accepts this PNG header and the container has an IEND, but no pixel data.
      await writeFile(cover, Buffer.concat([original.subarray(0, 33), original.subarray(-12)]));
      expect((await scanLibrary()).status).toBe('succeeded');
      const malformed = await photo();
      expect(malformed.previewUrl).toBeTruthy();
      for (const cookie of [requesterCookie, restrictedCookie]) {
        expect((await read(`/catalog/assets/${malformed.id}/preview`, cookie)).statusCode).toBe(422);
        const fallback = await read(`${url}/preview`, cookie);
        expect(fallback.statusCode).toBe(200);
        expect(fallback.headers['content-type']).toBe('image/webp');
        expect((await sharp(fallback.rawPayload).metadata()).width).toBe(cookie === restrictedCookie ? 640 : 960);
      }
      await writeFile(cover, original);
      expect((await read(`${url}/preview`)).statusCode).toBe(409);
    } finally {
      await writeFile(cover, original);
      await scanLibrary();
    }
  });

  it('renders a 3MF without an embedded image and shares the result only within the same access level', async () => {
    const id = (await pool.query("SELECT id FROM assets WHERE project_id=$1 AND name='slicer.3mf'", [projectId])).rows[0].id;
    const thumbnail = vi.fn(async () => null);
    const fallback = buildServer(pool, {
      pool, root, indexer, managedRoot: root, secureCookie: false, read3mfThumbnail: thumbnail,
    });
    const url = `/catalog/assets/${id}/preview`;
    const read = (cookie: string) => fallback.inject({ url, headers: { cookie } });
    try {
      const images = await Promise.all([read(operatorCookie), read(requesterCookie)]);
      expect(thumbnail).toHaveBeenCalledTimes(1);
      for (const image of images) {
        expect(image.headers['content-type']).toBe('image/webp');
        expect(image.headers['cache-control']).toBe('private, no-store');
        expect((await sharp(image.rawPayload).metadata()).width).toBe(960);
      }
      const restricted = await read(restrictedCookie);
      expect((await sharp(restricted.rawPayload).metadata()).width).toBe(640);
      expect((await read(restrictedCookie)).rawPayload).toEqual(restricted.rawPayload);
      expect(thumbnail).toHaveBeenCalledTimes(1);
      expect((await fallback.inject({ url })).statusCode).toBe(401);
    } finally {
      await fallback.close();
    }
  });

  it('warms an existing cover without a request, then enforces role and source checks on disk hits', async () => {
    const file = (await pool.query<{ id: string; relative_path: string }>(
      "SELECT id,relative_path FROM assets WHERE project_id=$1 AND name='slicer.3mf'", [projectId])).rows[0];
    await pool.query('UPDATE projects SET preview_asset_id=$2 WHERE id=$1', [projectId, file.id]);
    const thumbnail = vi.fn(read3mfThumbnailFromHandle);
    const start = () => buildServer(pool, {
      pool, root, indexer, managedRoot: root, secureCookie: false, read3mfThumbnail: thumbnail,
      importStorage: { intakeRoot: intake, managedRoot: root }, previews: createPreviewWorker(pool),
    });
    const url = `/catalog/projects/${projectId}/preview`;
    const source = path.join(root, file.relative_path);
    let app = start();
    try {
      await app.ready();
      await vi.waitFor(async () => {
        const names = await readdir(path.join(intake, '.preview-cache'));
        expect(names.filter(name => name.endsWith('.poster'))).toHaveLength(2);
      }, { timeout: 5000 });
      expect(thumbnail).toHaveBeenCalledOnce();
      await app.close();
      app = start();
      const restricted = await app.inject({ url, headers: { cookie: restrictedCookie } });
      const trusted = await app.inject({ url, headers: { cookie: operatorCookie } });
      const small = await sharp(restricted.rawPayload).metadata();
      expect(small.width).toBe(640);
      expect(small.exif).toBeUndefined();
      expect((await sharp(trusted.rawPayload).metadata()).exif).toBeDefined();
      expect(thumbnail).toHaveBeenCalledOnce();
      await rename(source, `${source}.offline`);
      try {
        expect((await app.inject({ url, headers: { cookie: restrictedCookie } })).statusCode).toBe(410);
      } finally { await rename(`${source}.offline`, source); }
    } finally {
      await app.close();
      await pool.query('UPDATE projects SET preview_asset_id=NULL WHERE id=$1', [projectId]);
    }
  });

  it('rejects symlink escapes and marks historical versions unavailable', async () => {
    const file = path.join(root, rootName, 'Gadgets', 'Desk Lamp', 'files', 'part 02.stl');
    await rm(file);
    await symlink(path.join(outside, 'private.stl'), file);
    expect((await server.inject({
      url: `/catalog/assets/${assetId}/preview`, headers: { cookie: operatorCookie },
    })).statusCode).toBe(422);
    expect((await server.inject({
      method: 'GET', url: `/catalog/assets/${assetId}/download`, headers: { cookie: operatorCookie },
    })).statusCode).toBe(422);
    await rm(file);
    await writeFile(file,
      'solid changed\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 3 0 0\nvertex 0 3 0\nendloop\nendfacet\nendsolid changed');
    expect((await scanLibrary()).status).toBe('succeeded');
    const detail = await server.inject({
      method: 'GET', url: `/catalog/projects/${projectId}`, headers: { cookie: operatorCookie },
    });
    const part = detail.json().project.files.find((file: { name: string }) => file.name === 'part 02.stl');
    expect(part.id).toBe(assetId);
    expect(part.versionId).not.toBe(versionId);
    expect((await server.inject({
      method: 'GET', url: `/catalog/assets/${assetId}/download?versionId=${versionId}`,
      headers: { cookie: operatorCookie },
    })).statusCode).toBe(410);
  });

  it('serves managed files and client paths only from managed storage and rejects managed boundary changes', async () => {
    const managedRoot = path.join(outside, 'managed');
    const projectPath = `${rootName}/Gadgets/Explicit Managed`;
    const projectRelativePath = 'models/docs/exports/images/Blue/managed.stl';
    const relativePath = `${projectPath}/${projectRelativePath}`;
    const contents = 'solid managed\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 7 0 0\nvertex 0 7 0\nendloop\nendfacet\nendsolid managed';
    await mkdir(path.dirname(path.join(managedRoot, relativePath)), { recursive: true });
    await writeFile(path.join(managedRoot, relativePath), contents);
    await mkdir(path.dirname(path.join(root, relativePath)), { recursive: true });
    await writeFile(path.join(root, relativePath), 'legacy decoy');
    const stats = await stat(path.join(managedRoot, relativePath));
    const managedProject = (await pool.query<{ id: string }>(
      `INSERT INTO projects (storage_kind, relative_path, name)
       VALUES ('managed', $1, 'Explicit managed project') RETURNING id`, [projectPath],
    )).rows[0].id;
    const managedAsset = randomUUID();
    const managedVersion = randomUUID();
    await pool.query(
      `INSERT INTO assets (id, project_id, storage_kind, relative_path, project_relative_path,
       name, kind, extension, size_bytes, mtime_ms)
       VALUES ($1,$2,'managed',$3,$4,'managed.stl','mesh','.stl',$5,$6)`,
      [managedAsset, managedProject, relativePath, projectRelativePath, stats.size, Math.trunc(stats.mtimeMs)],
    );
    await pool.query(
      `INSERT INTO asset_versions (id, asset_id, content_hash, size_bytes, mtime_ms) VALUES ($1,$2,$3,$4,$5)`,
      [managedVersion, managedAsset, createHash('sha256').update(contents).digest('hex'), stats.size, Math.trunc(stats.mtimeMs)],
    );
    await pool.query('UPDATE assets SET current_version_id = $2 WHERE id = $1', [managedAsset, managedVersion]);
    const managedServer = buildServer(pool, {
      pool, root, managedRoot, indexer, secureCookie: false,
      managedClientMountPrefix: '/managed',
    });
    const noPrefixServer = buildServer(pool, {
      pool, root, managedRoot, indexer, secureCookie: false,
    });
    const noStorageServer = buildServer(pool, { pool, root, indexer, secureCookie: false });
    const headers = { cookie: operatorCookie };
    try {
      const detail = (await managedServer.inject({ url: `/catalog/projects/${managedProject}`, headers })).json().project;
      expect(detail).toMatchObject({ storageKind: 'managed', name: 'Explicit managed project', isBoundary: false,
        clientPath: `/managed/${projectPath}` });
      expect(detail.files[0]).toMatchObject({ clientPath: `/managed/${relativePath}`, variant: 'Blue' });
      const withoutPrefix = (await noPrefixServer.inject({ url: `/catalog/projects/${managedProject}`, headers })).json().project;
      expect(withoutPrefix.clientPath).toBeNull();
      expect(withoutPrefix.files[0].clientPath).toBeNull();
      const listing = (await managedServer.inject({ url: '/catalog/projects?q=Explicit%20managed', headers })).json();
      expect(listing.items.find((item: { id: string }) => item.id === managedProject))
        .toMatchObject({ storageKind: 'managed', clientPath: `/managed/${projectPath}` });
      const download = await managedServer.inject({
        url: `/catalog/assets/${managedAsset}/download?versionId=${managedVersion}`, headers,
      });
      expect(download.statusCode).toBe(200);
      expect(download.body).toBe(contents);
      expect((await managedServer.inject({ url: `/catalog/assets/${managedAsset}/preview`, headers })).statusCode).toBe(200);
      expect((await managedServer.inject({ url: `/catalog/projects/${managedProject}/preview`, headers })).statusCode).toBe(200);
      const geometry = await managedServer.inject({ url: `/catalog/assets/${managedAsset}/geometry`, headers });
      expect(geometry.statusCode).toBe(200);
      expect(geometry.json().triangles).toEqual([[[0, 0, 0], [7, 0, 0], [0, 7, 0]]]);
      for (const isBoundary of [true, false]) {
        expect((await managedServer.inject({ method: 'PUT', url: '/library/legacy-boundaries', headers,
          payload: { projectId: managedProject, isBoundary } })).statusCode).toBe(404);
      }
      expect((await pool.query('SELECT * FROM project_boundary_overrides WHERE relative_path = $1', [projectPath])).rows)
        .toHaveLength(0);
      expect((await managedServer.inject({ method: 'PUT', url: '/library/legacy-boundaries', headers,
        payload: { relativePath: projectPath, kind: 'project' } })).statusCode).toBe(200);
      expect((await managedServer.inject({ url: `/catalog/projects/${managedProject}`, headers })).json().project.isBoundary)
        .toBe(false);
      expect((await managedServer.inject({ url: `/catalog/projects/${projectId}`, headers })).json().project.isBoundary)
        .toBe(false);
      expect((await managedServer.inject({ method: 'DELETE', url: '/library/legacy-boundaries', headers,
        payload: { relativePath: projectPath } })).statusCode).toBe(204);
      for (const route of ['download', 'preview', 'geometry']) {
        expect((await noStorageServer.inject({ url: `/catalog/assets/${managedAsset}/${route}`, headers })).statusCode).toBe(503);
      }
      await rename(managedRoot, `${managedRoot}-offline`);
      for (const route of ['download', 'preview', 'geometry']) {
        expect((await managedServer.inject({ url: `/catalog/assets/${managedAsset}/${route}`, headers })).statusCode).toBe(503);
      }
    } finally {
      await managedServer.close();
      await noPrefixServer.close();
      await noStorageServer.close();
    }
  });

  it('does not treat an offline library root as a missing asset', async () => {
    const offline = `${root}-offline`;
    await rename(root, offline);
    root = offline;
    const response = await server.inject({
      method: 'GET', url: `/catalog/assets/${assetId}/download`,
      headers: { cookie: operatorCookie },
    });
    expect(response.statusCode).toBe(503);
    expect((await scanLibrary()).status).toBe('offline');
    const detail = await server.inject({
      method: 'GET', url: `/catalog/projects/${projectId}`, headers: { cookie: operatorCookie },
    });
    const part = detail.json().project.files.find((file: { name: string }) => file.name === 'part 02.stl');
    expect(part.available).toBe(true);
  });

  it('keeps household identities and sessions server-enforced', async () => {
    const me = await server.inject({ method: 'GET', url: '/auth/me', headers: { cookie: requesterCookie } });
    expect(me.statusCode).toBe(200);
    expect(me.json().user).toMatchObject({ username: requesterName, role: 'requester' });
    const invalid = await server.inject({
      method: 'POST', url: '/auth/login',
      payload: { username: username, password: 'an incorrect passphrase' },
    });
    expect(invalid.statusCode).toBe(401);
    const boundary = `${rootName}/Gadgets`;
    expect((await server.inject({
      method: 'PUT', url: '/library/legacy-boundaries', headers: { cookie: requesterCookie },
      payload: { relativePath: boundary, kind: 'collection' },
    })).statusCode).toBe(403);
    expect((await server.inject({
      method: 'PUT', url: '/library/legacy-boundaries', headers: { cookie: operatorCookie },
      payload: { relativePath: '../outside', kind: 'project' },
    })).statusCode).toBe(422);
    expect((await server.inject({
      method: 'PUT', url: '/library/legacy-boundaries', headers: { cookie: operatorCookie },
      payload: { relativePath: boundary, kind: 'collection' },
    })).statusCode).toBe(200);
    expect((await server.inject({
      method: 'DELETE', url: '/library/legacy-boundaries', headers: { cookie: operatorCookie },
      payload: { relativePath: boundary },
    })).statusCode).toBe(204);
    const logout = await server.inject({
      method: 'POST', url: '/auth/logout', headers: { cookie: requesterCookie },
    });
    expect(logout.statusCode).toBe(204);
    expect((await server.inject({
      method: 'GET', url: '/auth/me', headers: { cookie: requesterCookie },
    })).statusCode).toBe(401);
  });

  it('reserves sign-in attempts before asynchronous password checks', async () => {
    const attempts = await Promise.all(Array.from({ length: 12 }, () => server.inject({
      method: 'POST', url: '/auth/login',
      payload: { username, password: 'an incorrect passphrase' },
    })));
    expect(attempts.filter((response) => response.statusCode === 429).length).toBeGreaterThanOrEqual(3);
    expect((await server.inject({
      method: 'POST', url: '/auth/login',
      payload: { username, password: 'an incorrect passphrase' },
    })).statusCode).toBe(429);
  });
});
