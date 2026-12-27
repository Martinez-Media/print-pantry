import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdtemp, mkdir, open, readFile, rename, rm, symlink, unlink, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { crc32, deflateRawSync } from 'node:zlib';
import { eq, inArray, like } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDatabase, createPool, libraryMutationLock, runMigrations, schema } from '@print-pantry/db';
import sharp from 'sharp';
import { classifyLibraryExtension, createLibraryIndexer, inspectThreeMfKind, Invalid3mfError, read3mfGeometryFromHandle,
  read3mfRenderGeometryFromHandle, read3mfThumbnail, read3mfThumbnailFromHandle, readThreeMfThumbnail, ScanInProgressError } from './index.js';
import { inspectThreeMf } from './preview.js';
import { paintFaces } from './model-colors.js';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('TEST_DATABASE_URL must point to an isolated test database');
if (new URL(url).pathname !== '/print_pantry_test') throw new Error('TEST_DATABASE_URL must target print_pantry_test');

const pool = createPool(url);
const db = createDatabase(pool);
let root = '';
let prefix = '';
let offlineRoot = '';
const runIds: string[] = [];

function zipFixture(files: Record<string, Buffer> | [string, Buffer][], compressed = false): Buffer {
  const entries = Array.isArray(files) ? files : Object.entries(files);
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of entries) {
    const filename = Buffer.from(name);
    const stored = compressed ? deflateRawSync(content) : content;
    const checksum = crc32(content);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(compressed ? 8 : 0, 8);
    header.writeUInt32LE(checksum, 14);
    header.writeUInt32LE(stored.length, 18);
    header.writeUInt32LE(content.length, 22);
    header.writeUInt16LE(filename.length, 26);
    local.push(header, filename, stored);
    const directory = Buffer.alloc(46);
    directory.writeUInt32LE(0x02014b50, 0);
    directory.writeUInt16LE(20, 4);
    directory.writeUInt16LE(20, 6);
    directory.writeUInt16LE(compressed ? 8 : 0, 10);
    directory.writeUInt32LE(checksum, 16);
    directory.writeUInt32LE(stored.length, 20);
    directory.writeUInt32LE(content.length, 24);
    directory.writeUInt16LE(filename.length, 28);
    directory.writeUInt32LE(offset, 42);
    central.push(directory, filename);
    offset += header.length + filename.length + stored.length;
  }
  const centralSize = central.reduce((size, chunk) => size + chunk.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, ...central, end]);
}

function thumbnailFixture() {
  return sharp({ create: { width: 3, height: 2, channels: 3, background: '#ff5522' } }).png().toBuffer();
}

async function fixture(path: string, content: string | Buffer = 'solid fixture'): Promise<void> {
  const fullPath = join(root, prefix, path);
  await mkdir(join(fullPath, '..'), { recursive: true });
  await writeFile(fullPath, content);
}

async function scan(indexer: ReturnType<typeof createLibraryIndexer>) {
  const result = await indexer.rescan();
  runIds.push(result.id);
  return result;
}

beforeAll(async () => runMigrations(url));
afterAll(async () => pool.end());
beforeEach(async () => {
  root = await mkdtemp(join(process.cwd(), '.pp-indexer-'));
  prefix = randomUUID();
  offlineRoot = '';
});
afterEach(async () => {
  if (offlineRoot) await rm(offlineRoot, { recursive: true, force: true });
  await rm(root, { recursive: true, force: true });
  const overrides = await db.select().from(schema.projectBoundaryOverrides)
    .where(like(schema.projectBoundaryOverrides.relativePath, `${prefix}/%`));
  for (const override of overrides) {
    await db.delete(schema.projectBoundaryOverrides)
      .where(eq(schema.projectBoundaryOverrides.relativePath, override.relativePath));
  }
  const projects = await db.select({ id: schema.projects.id }).from(schema.projects)
    .where(like(schema.projects.relativePath, `${prefix}/%`));
  const ids = projects.map((project) => project.id);
  if (ids.length) {
    const assets = await db.select({ id: schema.assets.id }).from(schema.assets)
      .where(inArray(schema.assets.projectId, ids));
    const assetIds = assets.map((asset) => asset.id);
    if (assetIds.length) {
      await db.update(schema.assets).set({ currentVersionId: null }).where(inArray(schema.assets.id, assetIds));
      await db.delete(schema.assetVersions).where(inArray(schema.assetVersions.assetId, assetIds));
      await db.delete(schema.assets).where(inArray(schema.assets.id, assetIds));
    }
    await db.delete(schema.projects).where(inArray(schema.projects.id, ids));
  }
  const categories = await db.select().from(schema.categories)
    .where(like(schema.categories.relativePath, `${prefix}%`));
  for (const category of categories.sort((a, b) => b.relativePath.length - a.relativePath.length)) {
    await db.delete(schema.categories).where(eq(schema.categories.id, category.id));
  }
  if (runIds.length) {
    await db.delete(schema.scanErrors).where(inArray(schema.scanErrors.runId, runIds));
    await db.delete(schema.scanRuns).where(inArray(schema.scanRuns.id, runIds));
    runIds.length = 0;
  }
});

describe('read-only catalog reconciliation', () => {
  it('chooses 3MF thumbnails by primary, plate number, full size and format', async () => {
    const png = await thumbnailFixture();
    const jpeg = await sharp(png).jpeg().toBuffer();
    const file = join(root, 'plates.3mf');
    const write = (images: Record<string, Buffer>) => writeFile(file, zipFixture({
      '[Content_Types].xml': Buffer.from('<Types/>'), '3D/3dmodel.model': Buffer.from('<model/>'),
      '3D/Textures/thumbnail.png': png, 'Metadata/top_1.png': png, 'Metadata/pick_1.png': png,
      '3D/Textures/plate_1.png': png, ...images,
    }));
    await write({});
    expect(await inspectThreeMf(file)).toBeNull();
    const small = { 'Metadata/plate_10.png': png, 'Metadata/PLATE_2_SMALL.PNG': png };
    const dim = { ...small, 'Metadata/plate_no_light_2.png': png };
    const full = { ...dim, 'Metadata/plate_2.jpeg': jpeg };
    for (const [images, expected] of [
      [small, 'Metadata/PLATE_2_SMALL.PNG'],
      [dim, 'Metadata/plate_no_light_2.png'],
      [full, 'Metadata/plate_2.jpeg'],
      [{ ...full, 'Metadata/plate_2.png': png }, 'Metadata/plate_2.png'],
      [{ ...full, 'Metadata/thumbnail.jpg': jpeg }, 'Metadata/thumbnail.jpg'],
    ] as const) {
      await write(images);
      expect(await inspectThreeMf(file)).toBe(expected);
    }
    await write(full);
    expect(await readThreeMfThumbnail(file, 'Metadata/plate_2.jpeg')).toEqual({ contentType: 'image/jpeg', bytes: jpeg });
    await expect(readThreeMfThumbnail(file, '3D/Textures/thumbnail.png')).rejects.toThrow('thumbnail not found');
  });

  it('rejects invalid 3MF plate images within the recognized filenames', async () => {
    const png = await thumbnailFixture();
    const file = join(root, 'plates.3mf');
    for (const [name, bytes, error] of [
      ['plate_1.png', png.subarray(0, 32), 'Invalid 3MF thumbnail'],
      ['plate_1.jpg', png, 'Invalid 3MF thumbnail'],
      ['plate_1.png', await sharp({ create: { width: 4001, height: 4000, channels: 3, background: '#112233' } }).png().toBuffer(), 'Invalid 3MF thumbnail'],
      ['plate_1.png', Buffer.alloc(4 * 1024 * 1024 + 1), 'thumbnail exceeds size limit'],
    ] as const) {
      await writeFile(file, zipFixture({
        '[Content_Types].xml': Buffer.from('<Types/>'), '3D/3dmodel.model': Buffer.from('<model/>'),
        [`Metadata/${name}`]: bytes, 'Metadata/plate_2.png': png,
      }));
      await expect(read3mfThumbnail(file)).rejects.toThrow(error);
    }
  });

  it('streams and deterministically samples a multipart build larger than 16 MiB', async () => {
    const faceCount = 256_000;
    const face = '<triangle v1="125000" v2="125001" v3="125002" pid="1" p1="1"/>';
    const xml = `<model><resources><object id="1"><mesh><vertices>
      ${'<vertex x="0" y="0" z="0"/>'.repeat(125_000)}
      <vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vertex x="0" y="2" z="0"/>
      </vertices><triangles>${face.repeat(faceCount)}</triangles></mesh></object></resources></model>`;
    expect(Buffer.byteLength(xml)).toBeGreaterThan(16 * 1024 * 1024);
    const file = join(root, 'large.3mf');
    await writeFile(file, zipFixture({
      '3D/Objects/part.model': Buffer.from(xml),
      '3D/3dmodel.model': Buffer.from(`<model xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06">
        <resources><object id="2"><components>
        <component p:path="/3D/Objects/part.model" objectid="1" transform="2 0 0 0 2 0 0 0 1 4 0 0"/>
        </components></object></resources><build>
        <item objectid="2" transform="0 1 0 -1 0 0 0 0 1 10 1 0"/>
        <item objectid="2" transform="1 0 0 0 1 0 0 0 1 20 0 0"/>
        </build></model>`),
    }, true));
    const handle = await open(file);
    let turns = 0;
    const timer = setInterval(() => { turns++; }, 10);
    try {
      const { sampled, triangles } = await read3mfGeometryFromHandle(handle);
      expect(sampled).toBe(true);
      expect(triangles).toHaveLength(75_000);
      expect(triangles[37_499]).toEqual([[10, 5, 0], [10, 7, 0], [6, 5, 0]]);
      expect(triangles[37_500]).toEqual([[24, 0, 0], [26, 0, 0], [24, 4, 0]]);
      expect(turns).toBeGreaterThan(1);
    } finally {
      clearInterval(timer);
      await handle.close();
    }
  });

  it('keeps complete 3MF builds through each preview budget and rejects oversized static renders', async () => {
    const file = join(root, 'placements.3mf');
    const face = '<triangle v1="0" v2="1" v3="2"/>';
    for (const copies of [250, 350, 351]) {
      const model = `<model><resources><object id="1"><mesh><vertices>
        <vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vertex x="0" y="1" z="0"/>
        </vertices><triangles>${face.repeat(1000)}</triangles></mesh></object></resources>
        <build>${'<item objectid="1"/>'.repeat(copies - 1)}
        <item objectid="1" transform="1 0 0 0 1 0 0 0 1 7 0 0"/></build></model>`;
      await writeFile(file, zipFixture({ '3D/3dmodel.model': Buffer.from(model) }));
      const handle = await open(file);
      try {
        if (copies === 351) {
          await expect(read3mfRenderGeometryFromHandle(handle)).rejects.toThrow('too many triangles');
        } else {
          const read = copies === 250 ? read3mfGeometryFromHandle : read3mfRenderGeometryFromHandle;
          const { triangles, sampled } = await read(handle);
          expect(sampled).toBe(false);
          expect(triangles).toHaveLength(1000 * copies);
          expect(triangles.at(-1)).toEqual([[7, 0, 0], [8, 0, 0], [7, 1, 0]]);
        }
      } finally { await handle.close(); }
    }
  });

  it('caps aggregate 3MF part bytes and mesh records independently', async () => {
    const file = join(root, 'aggregate.3mf');
    const part = Buffer.alloc(16 * 1024 * 1024 + 1, ' ');
    await writeFile(file, zipFixture({ '3D/3dmodel.model': part, '3D/part.model': part }, true));
    const bytes = await open(file);
    try { await expect(read3mfGeometryFromHandle(bytes)).rejects.toThrow('model exceeds size limit'); }
    finally { await bytes.close(); }
    const vertex = '<vertex x="0" y="0" z="0"/>';
    const xml = Buffer.from(`<model><resources><object id="1"><mesh><vertices>${vertex.repeat(375_001)}</vertices></mesh></object></resources></model>`);
    await writeFile(file, zipFixture({ '3D/3dmodel.model': xml, '3D/part.model': xml }, true));
    const records = await open(file);
    try { await expect(read3mfGeometryFromHandle(records)).rejects.toThrow('mesh exceeds record limit'); }
    finally { await records.close(); }
  });

  it('rejects oversized XML sections, invalid geometry and overexpanded component builds', async () => {
    const mesh = `<object id="1"><mesh><vertices><vertex x="0" y="0" z="0"/></vertices>
      <triangles><triangle v1="0" v2="0" v3="0"/></triangles></mesh></object>`;
    const componentTree = Array.from({ length: 18 }, (_, i) =>
      `<object id="${i + 2}"><components>${`<component objectid="${i + 1}"/>`.repeat(2)}</components></object>`).join('');
    const file = join(root, 'unsupported.3mf');
    for (const [xml, error] of [
      [`<model><!--${'a'.repeat(256 * 1024)}--></model>`, 'XML section exceeds size limit'],
      [`<model><resources>${mesh.replace('v3="0"', 'v3="1"')}</resources></model>`, 'invalid vertex'],
      ['<!DOCTYPE model><model/>', 'cannot contain a doctype'],
      ['<model><resources><object id="1"><components><component objectid="1"/></components></object></resources><build><item objectid="1"/></build></model>', 'component cycle'],
      [`<model><resources>${mesh}${componentTree}</resources><build><item objectid="19"/></build></model>`, 'component expansion exceeds limit'],
    ]) {
      await writeFile(file, zipFixture({ '3D/3dmodel.model': Buffer.from(xml) }));
      const handle = await open(file);
      try { await expect(read3mfGeometryFromHandle(handle)).rejects.toThrow(error); }
      finally { await handle.close(); }
    }
  });

  it('exports the shared, case-insensitive library extension classifier', () => {
    expect(['.STL', '.step', '.png', '.webloc', '.gcode', '.unknown'].map(classifyLibraryExtension))
      .toEqual(['mesh', 'source', 'image', 'document', 'print', 'other']);
  });

  it('indexes natural path ties and unique STEP/STL pairs in deterministic part order', async () => {
    const names = ['Buchse.stl', 'Büchse.stl', 'Öse.stl', 'Part 02.stl', 'Part 2.stl', 'Part 10.stl',
      'Small/steps/2.step', 'Small/stl/2.stl', 'Small/steps/10.step', 'Small/stl/10.stl', 'Zug.stl'];
    for (const name of [...names].reverse()) await fixture(`Models/Project/${name}`);
    const result = await scan(createLibraryIndexer({ db, root }));
    expect(result.status).toBe('succeeded');
    const assets = await db.select().from(schema.assets).where(like(schema.assets.relativePath, `${prefix}/Models/Project/%`));
    expect(assets.sort((a, b) => a.sortOrder - b.sortOrder).map((asset) => asset.projectRelativePath)).toEqual(names);
  });

  it('isolates managed records with colliding paths across successful, empty and offline legacy scans', async () => {
    await fixture('Models/Project/part.stl');
    const [category] = await db.insert(schema.categories).values({
      relativePath: `${prefix}/Curated`, name: 'Explicit managed category',
    }).returning();
    const managedProjects = await db.insert(schema.projects).values([{
      storageKind: 'managed', relativePath: `${prefix}/Models/Project`,
      categoryId: category.id, name: 'Authored managed name', description: 'Do not replace',
      tags: ['managed'], notes: 'Authored notes',
    }, {
      storageKind: 'managed', relativePath: `${prefix}/Managed missing`,
      categoryId: category.id, name: 'Missing managed name', missingAt: new Date('2025-01-01'),
    }]).returning();
    const managedAssets = await db.insert(schema.assets).values(managedProjects.map((project, index) => ({
      storageKind: 'managed' as const, projectId: project.id,
      relativePath: `${project.relativePath}/part.stl`, projectRelativePath: 'part.stl',
      name: 'Managed part', kind: 'mesh' as const, extension: '.stl',
      sizeBytes: 13, mtimeMs: 0, contentHash: 'managed-hash',
      missingAt: index ? new Date('2025-01-01') : null,
    }))).returning();
    for (const asset of managedAssets) {
      const [version] = await db.insert(schema.assetVersions).values({
        assetId: asset.id, contentHash: 'managed-hash', sizeBytes: 13, mtimeMs: 0,
        missingAt: asset.missingAt,
      }).returning();
      await db.update(schema.assets).set({ currentVersionId: version.id }).where(eq(schema.assets.id, asset.id));
    }
    const state = async () => ({
      projects: await db.select().from(schema.projects).where(inArray(schema.projects.id, managedProjects.map((p) => p.id))),
      assets: await db.select().from(schema.assets).where(inArray(schema.assets.id, managedAssets.map((a) => a.id))),
      versions: await db.select().from(schema.assetVersions)
        .where(inArray(schema.assetVersions.assetId, managedAssets.map((a) => a.id))),
      category: await db.select().from(schema.categories).where(eq(schema.categories.id, category.id)),
    });
    const before = await state();
    const indexer = createLibraryIndexer({ db, root });
    expect((await scan(indexer)).status).toBe('succeeded');
    expect(await state()).toEqual(before);
    const colliding = await db.select().from(schema.projects)
      .where(eq(schema.projects.relativePath, `${prefix}/Models/Project`));
    expect(colliding.map((project) => project.storageKind).sort()).toEqual(['legacy', 'managed']);
    const collidingAssets = await db.select().from(schema.assets)
      .where(eq(schema.assets.relativePath, `${prefix}/Models/Project/part.stl`));
    expect(collidingAssets.map((asset) => asset.storageKind).sort()).toEqual(['legacy', 'managed']);
    await rename(join(root, prefix, 'Models', 'Project'), join(root, prefix, 'Models', 'Renamed'));
    expect((await scan(indexer)).status).toBe('succeeded');
    expect(await state()).toEqual(before);
    await rm(join(root, prefix), { recursive: true });
    expect((await scan(indexer)).status).toBe('partial');
    expect(await state()).toEqual(before);
    expect((await scan(createLibraryIndexer({ db, root, allowEmptyLibrary: true }))).status).toBe('succeeded');
    expect(await state()).toEqual(before);
    offlineRoot = `${root}-offline`;
    await rename(root, offlineRoot);
    expect((await scan(indexer)).status).toBe('offline');
    expect(await state()).toEqual(before);
  });

  it('distinguishes model packages from slicer projects by inspected entries', async () => {
    const file = join(root, 'classified.3mf');
    const entries = { '[Content_Types].xml': Buffer.from('<Types></Types>'), '3D/3dmodel.model': Buffer.from('<model></model>') };
    for (const profile of [false, true]) {
      await writeFile(file, zipFixture({ ...entries, ...(profile ? { 'Metadata/project_settings.config': Buffer.from('{}') } : {}) }));
      const handle = await open(file, 'r');
      try {
        expect(await inspectThreeMfKind(handle)).toEqual(profile
          ? { kind: 'slicer-project', evidence: 'Metadata/project_settings.config' }
          : { kind: 'model', evidence: expect.stringContaining('no recognized slicer') });
      } finally { await handle.close(); }
    }
  });

  it('preserves component filament assignments, paint splits and transformed coordinates without changing legacy faces', async () => {
    const file = join(root, 'paint.3mf');
    const mesh = (id: number, paint = '') => `<object id="${id}"><mesh><vertices>
      <vertex x="0" y="0" z="0"/><vertex x="2" y="0" z="0"/><vertex x="0" y="2" z="0"/>
      </vertices><triangles><triangle v1="0" v2="1" v3="2" ${paint}/></triangles></mesh></object>`;
    await writeFile(file, zipFixture({
      '3D/3dmodel.model': Buffer.from(`<model><resources><object id="2"><components>
        <component path="/3D/Objects/a.model" objectid="1"/><component path="/3D/Objects/a.model" objectid="3"/>
        <component path="/3D/Objects/a.model" objectid="4" transform="1 0 0 0 1 0 0 0 1 10 0 0"/>
        </components></object></resources><build><item objectid="2"/></build></model>`),
      '3D/Objects/a.model': Buffer.from(`<model><resources>${mesh(1)}${mesh(3)}${mesh(4, 'paint_color="80C1"')}</resources></model>`),
      'Metadata/project_settings.config': Buffer.from('{"filament_colour":["#000000","#BC0900","#12ABCD"]}'),
      'Metadata/model_settings.config': Buffer.from(`<config><object id="2"><metadata key="extruder" value="1"/>
        <part id="1"><metadata key="name" value="Frame"/></part><part id="3"><metadata key="name" value="Text"/>
        <metadata key="extruder" value="2"/></part></object></config>`),
    }));
    const handle = await open(file);
    try {
      const { triangles, colors, sampled } = await read3mfGeometryFromHandle(handle, true);
      expect(sampled).toBe(false);
      expect(colors?.approximate).toBeUndefined();
      expect(colors?.slots.map(slot => colors.palette[slot])).toEqual([
        { label: 'Frame', hex: '#000000', filament: 1 }, { label: 'Text', hex: '#BC0900', filament: 2 },
        { label: 'Filament 3', hex: '#12ABCD', filament: 3 }, { label: 'Filament 2', hex: '#BC0900', filament: 2 },
      ]);
      expect(triangles.slice(2)).toEqual([[[11, 1, 0], [10, 2, 0], [10, 0, 0]], [[10, 0, 0], [12, 0, 0], [11, 1, 0]]]);
      expect((await read3mfGeometryFromHandle(handle)).triangles).toHaveLength(3);
    } finally { await handle.close(); }
  });

  it('decodes nested paint in reverse child order, bounding malformed and over-budget trees', () => {
    const face: Parameters<typeof paintFaces>[0] = [[0, 0, 0], [2, 0, 0], [0, 2, 0]];
    expect(paintFaces(face, '4802', 3)?.map(leaf => leaf.filament)).toEqual([0, 2, 1]);
    expect(paintFaces(face, '4484813', 5)?.map(leaf => leaf.filament)).toEqual([2, 1, 2, 1, 1]);
    expect(paintFaces(face, '44443', 3)).toBeUndefined();
    for (const invalid of ['C', '4444F', 'xyz', '44', '4'.repeat(4097), '1'.repeat(18)]) {
      expect(paintFaces(face, invalid, 64)).toBeUndefined();
    }
  });

  it('extracts transformed mesh geometry in the native units of a 3MF build', async () => {
    const model = `<?xml version="1.0" encoding="UTF-8"?>
      <model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" unit="inch">
        <resources>
          <object id="1" type="model"><mesh>
            <vertices><vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vertex x="0" y="1" z="0"/></vertices>
            <triangles><triangle v1="0" v2="1" v3="2"/></triangles>
          </mesh></object>
          <object id="2" type="model"><components><component objectid="1" transform="1 0 0 0 1 0 0 0 1 2 0 0"/></components></object>
        </resources>
        <build><item objectid="2" transform="1 0 0 0 1 0 0 0 1 0 3 0"/></build>
      </model>`;
    const file = join(root, 'transformed.3mf');
    await writeFile(file, zipFixture({ '3D/3dmodel.model': Buffer.from(model) }));
    const handle = await open(file);
    try {
      expect(await read3mfGeometryFromHandle(handle)).toEqual({
        triangles: [[[2, 3, 0], [3, 3, 0], [2, 4, 0]]],
        sampled: false,
      });
    } finally {
      await handle.close();
    }
  });

  it('indexes sidecars and associated paths, then skips unchanged hashes and preserves authored metadata', async () => {
    await fixture('Models/Project/parts/Part 2.stl');
    await fixture('Models/Project/parts/Part 10.stl');
    await fixture('Models/Project/metadata.json', JSON.stringify({
      description: 'From sidecar', tags: ['useful'], designer: 'Designer', sourceUrl: 'https://example.invalid/model',
      license: 'CC0', notes: 'Original notes',
    }));
    const indexer = createLibraryIndexer({ db, root });
    const first = await scan(indexer);
    expect(first.status).toBe('succeeded');
    expect(first.hashedFiles).toBe(3);
    const [project] = await db.select().from(schema.projects).where(eq(schema.projects.relativePath, `${prefix}/Models/Project`));
    expect(project).toMatchObject({ description: 'From sidecar', tags: ['useful'], designer: 'Designer', license: 'CC0' });
    const assets = await db.select().from(schema.assets).where(eq(schema.assets.projectId, project.id));
    expect(assets.map((asset) => asset.projectRelativePath).sort()).toEqual([
      'metadata.json', 'parts/Part 10.stl', 'parts/Part 2.stl',
    ]);
    expect(assets.sort((a, b) => a.sortOrder - b.sortOrder).map((asset) => asset.name))
      .toEqual(['metadata.json', 'Part 2.stl', 'Part 10.stl']);
    await db.update(schema.projects).set({ description: 'Edited by user', tags: ['custom'] })
      .where(eq(schema.projects.id, project.id));
    const second = await scan(indexer);
    expect(second).toMatchObject({ status: 'succeeded', hashedFiles: 0 });
    expect((await db.select().from(schema.projects).where(eq(schema.projects.id, project.id)))[0])
      .toMatchObject({ description: 'Edited by user', tags: ['custom'] });
    const versionCount = await db.select().from(schema.assetVersions);
    expect(versionCount).toHaveLength(3);
    await fixture('Models/Project/parts/Part 2.stl', 'updated mesh content');
    const third = await scan(indexer);
    expect(third.hashedFiles).toBe(1);
    const versions = await db.select().from(schema.assetVersions);
    expect(versions).toHaveLength(4);
  });

  it('keeps project, asset, and version IDs through unambiguous moves and marks missing on authoritative scans', async () => {
    await fixture('Category/Sub/Original/a.stl', 'part a');
    await fixture('Category/Sub/Original/b.stl', 'part b');
    const indexer = createLibraryIndexer({ db, root });
    await scan(indexer);
    const [project] = await db.select().from(schema.projects).where(eq(schema.projects.relativePath, `${prefix}/Category/Sub/Original`));
    const initial = await db.select().from(schema.assets).where(eq(schema.assets.projectId, project.id));
    await rename(join(root, prefix, 'Category/Sub/Original'), join(root, prefix, 'Category/Sub/Renamed'));
    expect((await scan(indexer)).status).toBe('succeeded');
    const [renamed] = await db.select().from(schema.projects).where(eq(schema.projects.id, project.id));
    expect(renamed.relativePath).toBe(`${prefix}/Category/Sub/Renamed`);
    await rename(join(root, renamed.relativePath, 'a.stl'), join(root, renamed.relativePath, 'renamed.stl'));
    expect((await scan(indexer)).status).toBe('succeeded');
    const [asset] = await db.select().from(schema.assets).where(eq(schema.assets.id, initial.find((item) => item.name === 'a.stl')!.id));
    expect(asset).toMatchObject({ name: 'renamed.stl', currentVersionId: initial.find((item) => item.name === 'a.stl')!.currentVersionId });
    await unlink(join(root, renamed.relativePath, 'b.stl'));
    expect((await scan(indexer)).status).toBe('succeeded');
    const [missing] = await db.select().from(schema.assets).where(eq(schema.assets.id, initial.find((item) => item.name === 'b.stl')!.id));
    expect(missing.missingAt).toBeInstanceOf(Date);
    const [version] = await db.select().from(schema.assetVersions).where(eq(schema.assetVersions.id, missing.currentVersionId!));
    expect(version.missingAt).toBeInstanceOf(Date);
    await fixture('Category/Sub/Renamed/b.stl', 'part b');
    expect((await scan(indexer)).status).toBe('succeeded');
    const [restored] = await db.select().from(schema.assets).where(eq(schema.assets.id, missing.id));
    expect(restored).toMatchObject({ currentVersionId: missing.currentVersionId, missingAt: null });
    expect((await db.select().from(schema.assetVersions).where(eq(schema.assetVersions.id, version.id)))[0].missingAt).toBeNull();
  });

  it('preserves a moved project and its files when another project reuses the old path', async () => {
    await fixture('Category/Sub/Original/model.stl', 'original model');
    const indexer = createLibraryIndexer({ db, root });
    expect((await scan(indexer)).status).toBe('succeeded');
    const [original] = await db.select().from(schema.projects)
      .where(eq(schema.projects.relativePath, `${prefix}/Category/Sub/Original`));
    const [originalAsset] = await db.select().from(schema.assets)
      .where(eq(schema.assets.projectId, original.id));
    await db.update(schema.projects).set({ notes: 'Keep with original' }).where(eq(schema.projects.id, original.id));
    await rename(join(root, original.relativePath), join(root, prefix, 'Category/Sub/Relocated'));
    await fixture('Category/Sub/Original/model.stl', 'replacement model');

    expect((await scan(indexer)).status).toBe('succeeded');
    expect((await db.select().from(schema.projects).where(eq(schema.projects.id, original.id)))[0])
      .toMatchObject({ relativePath: `${prefix}/Category/Sub/Relocated`, notes: 'Keep with original' });
    const [replacement] = await db.select().from(schema.projects)
      .where(eq(schema.projects.relativePath, `${prefix}/Category/Sub/Original`));
    expect(replacement.id).not.toBe(original.id);
    const [movedAsset] = await db.select().from(schema.assets)
      .where(eq(schema.assets.id, originalAsset.id));
    expect(movedAsset).toMatchObject({
      projectId: original.id, relativePath: `${prefix}/Category/Sub/Relocated/model.stl`,
      currentVersionId: originalAsset.currentVersionId,
    });
    const [replacementAsset] = await db.select().from(schema.assets)
      .where(eq(schema.assets.projectId, replacement.id));
    expect(replacementAsset.id).not.toBe(originalAsset.id);
  });

  it('preserves a renamed asset when a different file reuses its filename', async () => {
    await fixture('Category/Sub/Project/a.stl', 'original part');
    const indexer = createLibraryIndexer({ db, root });
    expect((await scan(indexer)).status).toBe('succeeded');
    const [original] = await db.select().from(schema.assets)
      .where(eq(schema.assets.relativePath, `${prefix}/Category/Sub/Project/a.stl`));
    const parent = join(root, prefix, 'Category/Sub/Project');
    await rename(join(parent, 'a.stl'), join(parent, 'b.stl'));
    await fixture('Category/Sub/Project/a.stl', 'replacement part');

    expect((await scan(indexer)).status).toBe('succeeded');
    expect((await db.select().from(schema.assets).where(eq(schema.assets.id, original.id)))[0])
      .toMatchObject({
        relativePath: `${prefix}/Category/Sub/Project/b.stl`,
        currentVersionId: original.currentVersionId,
      });
    const [replacement] = await db.select().from(schema.assets)
      .where(eq(schema.assets.relativePath, `${prefix}/Category/Sub/Project/a.stl`));
    expect(replacement.id).not.toBe(original.id);
  });

  it('reports duplicate rename ambiguity without merging project identities', async () => {
    await fixture('Category/Sub/One/model.stl', 'duplicate');
    await fixture('Category/Sub/Two/model.stl', 'duplicate');
    const indexer = createLibraryIndexer({ db, root });
    await scan(indexer);
    const [original] = await db.select().from(schema.projects).where(eq(schema.projects.relativePath, `${prefix}/Category/Sub/One`));
    await rename(join(root, original.relativePath), join(root, prefix, 'Category/Sub/Three'));
    const result = await scan(indexer);
    expect(result.status).toBe('partial');
    const errors = await db.select().from(schema.scanErrors).where(eq(schema.scanErrors.runId, result.id));
    expect(errors.map((error) => error.code)).toContain('AMBIGUOUS_PROJECT');
    expect((await db.select().from(schema.projects).where(eq(schema.projects.id, original.id)))[0].missingAt).toBeNull();
  });

  it('leaves both project identities untouched when one moves onto the vacated path of another', async () => {
    await fixture('Category/Sub/A/model.stl', 'content from A');
    await fixture('Category/Sub/B/model.stl', 'content from B');
    const indexer = createLibraryIndexer({ db, root });
    await scan(indexer);
    const originalProjects = await db.select().from(schema.projects);
    const a = originalProjects.find((project) => project.relativePath === `${prefix}/Category/Sub/A`)!;
    const b = originalProjects.find((project) => project.relativePath === `${prefix}/Category/Sub/B`)!;
    await db.update(schema.projects).set({ notes: 'authored for A' }).where(eq(schema.projects.id, a.id));
    await db.update(schema.projects).set({ notes: 'authored for B' }).where(eq(schema.projects.id, b.id));
    const originalAssets = await db.select().from(schema.assets);
    await rm(join(root, prefix, 'Category/Sub/B'), { recursive: true });
    await rename(join(root, prefix, 'Category/Sub/A'), join(root, prefix, 'Category/Sub/B'));
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await scan(indexer);
      expect(result.status).toBe('partial');
      expect((await db.select().from(schema.scanErrors).where(eq(schema.scanErrors.runId, result.id)))
        .map((error) => error.code)).toContain('AMBIGUOUS_PROJECT');
      expect((await db.select().from(schema.projects).where(eq(schema.projects.id, a.id)))[0])
        .toMatchObject({ relativePath: a.relativePath, notes: 'authored for A', missingAt: null });
      expect((await db.select().from(schema.projects).where(eq(schema.projects.id, b.id)))[0])
        .toMatchObject({ relativePath: b.relativePath, notes: 'authored for B', missingAt: null });
      const currentAssets = await db.select().from(schema.assets);
      expect(currentAssets.map((asset) => [asset.id, asset.projectId, asset.relativePath, asset.currentVersionId])
        .sort()).toEqual(originalAssets.map((asset) => [asset.id, asset.projectId, asset.relativePath, asset.currentVersionId])
        .sort());
      expect(currentAssets.every((asset) => asset.missingAt === null)).toBe(true);
    }
    expect(await db.select().from(schema.assetVersions)).toHaveLength(2);
  });

  it('leaves both asset identities untouched when one moves onto a vacated filename', async () => {
    await fixture('Category/Sub/Project/a.stl', 'content from A');
    await fixture('Category/Sub/Project/b.stl', 'content from B');
    const indexer = createLibraryIndexer({ db, root });
    await scan(indexer);
    const original = await db.select().from(schema.assets);
    const parent = join(root, prefix, 'Category/Sub/Project');
    await unlink(join(parent, 'b.stl'));
    await rename(join(parent, 'a.stl'), join(parent, 'b.stl'));
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await scan(indexer);
      expect(result.status).toBe('partial');
      expect((await db.select().from(schema.scanErrors).where(eq(schema.scanErrors.runId, result.id)))
        .map((error) => error.code)).toContain('AMBIGUOUS_ASSET');
      const current = await db.select().from(schema.assets);
      expect(current.map((asset) => [asset.id, asset.relativePath, asset.currentVersionId])
        .sort()).toEqual(original.map((asset) => [asset.id, asset.relativePath, asset.currentVersionId]).sort());
      expect(current.every((asset) => asset.missingAt === null)).toBe(true);
    }
    expect(await db.select().from(schema.assetVersions)).toHaveLength(2);
  });

  it('protects metadata and missing state when storage is offline, empty, or only partially scanned', async () => {
    await fixture('Category/Sub/Project/model.stl');
    const indexer = createLibraryIndexer({ db, root });
    await scan(indexer);
    const [project] = await db.select().from(schema.projects).where(eq(schema.projects.relativePath, `${prefix}/Category/Sub/Project`));
    await db.update(schema.projects).set({ notes: 'Keep this note' }).where(eq(schema.projects.id, project.id));
    offlineRoot = `${root}-offline`;
    await rename(root, offlineRoot);
    expect((await scan(indexer)).status).toBe('offline');
    await rename(offlineRoot, root);
    offlineRoot = '';
    await rm(join(root, prefix), { recursive: true });
    expect((await scan(indexer)).status).toBe('partial');
    await mkdir(join(root, prefix, 'Category/Sub/Project'), { recursive: true });
    await symlink(join(process.cwd(), '.outside-library'), join(root, prefix, 'Category/Sub/Project/unsafe.stl'));
    const partial = await scan(indexer);
    expect(partial.status).toBe('partial');
    expect((await db.select().from(schema.projects).where(eq(schema.projects.id, project.id)))[0])
      .toMatchObject({ notes: 'Keep this note', missingAt: null });
    await unlink(join(root, prefix, 'Category/Sub/Project/unsafe.stl'));
  });

  it('keeps identities and authored metadata with the content when occupied project paths swap', async () => {
    await fixture('Category/Sub/A/model.stl', 'model-A');
    await fixture('Category/Sub/B/model.stl', 'model-B');
    const aFile = join(root, prefix, 'Category/Sub/A/model.stl');
    const bFile = join(root, prefix, 'Category/Sub/B/model.stl');
    const sameTime = new Date('2020-01-01T00:00:00Z');
    await utimes(aFile, sameTime, sameTime);
    await utimes(bFile, sameTime, sameTime);
    const indexer = createLibraryIndexer({ db, root });
    expect((await scan(indexer)).status).toBe('succeeded');
    const initialProjects = await db.select().from(schema.projects);
    const a = initialProjects.find((item) => item.relativePath === `${prefix}/Category/Sub/A`)!;
    const b = initialProjects.find((item) => item.relativePath === `${prefix}/Category/Sub/B`)!;
    const initialAssets = await db.select().from(schema.assets);
    const aAsset = initialAssets.find((item) => item.projectId === a.id)!;
    const bAsset = initialAssets.find((item) => item.projectId === b.id)!;
    await db.update(schema.projects).set({ notes: 'A authored', tags: ['A'] }).where(eq(schema.projects.id, a.id));
    await db.update(schema.projects).set({ notes: 'B authored', tags: ['B'] }).where(eq(schema.projects.id, b.id));
    const parent = join(root, prefix, 'Category/Sub');
    await rename(join(parent, 'A'), join(parent, 'moving'));
    await rename(join(parent, 'B'), join(parent, 'A'));
    await rename(join(parent, 'moving'), join(parent, 'B'));
    const result = await scan(indexer);
    expect(result).toMatchObject({ status: 'succeeded', hashedFiles: 2 });
    expect((await db.select().from(schema.projects).where(eq(schema.projects.id, a.id)))[0])
      .toMatchObject({ relativePath: `${prefix}/Category/Sub/B`, notes: 'A authored', tags: ['A'], missingAt: null });
    expect((await db.select().from(schema.projects).where(eq(schema.projects.id, b.id)))[0])
      .toMatchObject({ relativePath: `${prefix}/Category/Sub/A`, notes: 'B authored', tags: ['B'], missingAt: null });
    expect((await db.select().from(schema.assets).where(eq(schema.assets.id, aAsset.id)))[0])
      .toMatchObject({ projectId: a.id, relativePath: `${prefix}/Category/Sub/B/model.stl`,
        currentVersionId: aAsset.currentVersionId, missingAt: null });
    expect((await db.select().from(schema.assets).where(eq(schema.assets.id, bAsset.id)))[0])
      .toMatchObject({ projectId: b.id, relativePath: `${prefix}/Category/Sub/A/model.stl`,
        currentVersionId: bAsset.currentVersionId, missingAt: null });
  });

  it('keeps stable asset and version IDs when two filenames exchange contents', async () => {
    await fixture('Category/Sub/Project/one.stl', 'part-one');
    await fixture('Category/Sub/Project/two.stl', 'part-two');
    const indexer = createLibraryIndexer({ db, root });
    await scan(indexer);
    const initial = await db.select().from(schema.assets);
    const one = initial.find((asset) => asset.name === 'one.stl')!;
    const two = initial.find((asset) => asset.name === 'two.stl')!;
    const parent = join(root, prefix, 'Category/Sub/Project');
    await rename(join(parent, 'one.stl'), join(parent, 'moving.stl'));
    await rename(join(parent, 'two.stl'), join(parent, 'one.stl'));
    await rename(join(parent, 'moving.stl'), join(parent, 'two.stl'));
    expect((await scan(indexer)).status).toBe('succeeded');
    expect((await db.select().from(schema.assets).where(eq(schema.assets.id, one.id)))[0])
      .toMatchObject({ name: 'two.stl', currentVersionId: one.currentVersionId });
    expect((await db.select().from(schema.assets).where(eq(schema.assets.id, two.id)))[0])
      .toMatchObject({ name: 'one.stl', currentVersionId: two.currentVersionId });
  });

  it('never reads an external metadata sidecar through a symlink', async () => {
    await fixture('Category/Sub/Project/model.stl');
    const outside = await mkdtemp(join(process.cwd(), '.pp-sidecar-external-'));
    try {
      const external = join(outside, 'metadata.json');
      await writeFile(external, JSON.stringify({ description: 'external secret' }));
      await symlink(external, join(root, prefix, 'Category/Sub/Project/metadata.json'));
      const result = await scan(createLibraryIndexer({ db, root }));
      expect(result.status).toBe('partial');
      const errors = await db.select().from(schema.scanErrors).where(eq(schema.scanErrors.runId, result.id));
      expect(errors.some((error) => error.code === 'SYMLINK')).toBe(true);
      expect(errors.every((error) => !error.message.includes('external secret'))).toBe(true);
      const [project] = await db.select().from(schema.projects)
        .where(eq(schema.projects.relativePath, `${prefix}/Category/Sub/Project`));
      expect(project.description).toBeNull();
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it('respects explicit collection and project boundaries and configurable ignored names', async () => {
    await fixture('Category/Sub/Collection/First/a.stl');
    await fixture('Category/Sub/Collection/Second/b.stl');
    await fixture('Category/Sub/_recovery/keep.stl');
    await fixture('Category/Sub/temp/skip.stl');
    const indexer = createLibraryIndexer({ db, root });
    expect((await scan(indexer)).status).toBe('succeeded');
    const before = await db.select().from(schema.projects);
    expect(before.filter((project) => project.relativePath.startsWith(`${prefix}/`))
      .map((project) => project.name).sort()).toEqual(['First', 'Second', '_recovery'].sort());
    await db.insert(schema.projectBoundaryOverrides).values({
      relativePath: `${prefix}/Category/Sub/Collection`, kind: 'project',
    });
    expect((await scan(indexer)).status).toBe('succeeded');
    const after = await db.select().from(schema.projects);
    const collection = after.find((project) => project.relativePath === `${prefix}/Category/Sub/Collection`);
    expect(collection?.missingAt).toBeNull();
    const assets = await db.select().from(schema.assets).where(eq(schema.assets.projectId, collection!.id));
    expect(assets.sort((a, b) => a.sortOrder - b.sortOrder).map((asset) => asset.projectRelativePath))
      .toEqual(['First/a.stl', 'Second/b.stl']);
    await db.delete(schema.projectBoundaryOverrides).where(eq(schema.projectBoundaryOverrides.relativePath,
      `${prefix}/Category/Sub/Collection`));
  });

  it('validates malformed 3MF archives and extracts bounded embedded thumbnails', async () => {
    await fixture('Category/Sub/Project/broken.3mf', 'not a zip');
    const indexer = createLibraryIndexer({ db, root });
    const result = await scan(indexer);
    expect(result.status).toBe('partial');
    const errors = await db.select().from(schema.scanErrors).where(eq(schema.scanErrors.runId, result.id));
    expect(errors.map((error) => error.code)).toContain('INVALID_PREVIEW');
    expect(await readFile(join(root, prefix, 'Category/Sub/Project/broken.3mf'), 'utf8')).toBe('not a zip');
    const png = await thumbnailFixture();
    const valid = join(root, prefix, 'Category/Sub/Project/valid.3mf');
    await writeFile(valid, zipFixture({
      '[Content_Types].xml': Buffer.from('<Types/>'),
      '3D/3dmodel.model': Buffer.from('<model/>'),
      'Metadata/thumbnail.png': png,
    }));
    expect(await read3mfThumbnail(valid)).toEqual({ mimeType: 'image/png', bytes: png });
    const duplicate = join(root, prefix, 'Category/Sub/Project/duplicate.3mf');
    await writeFile(duplicate, zipFixture([
      ['[Content_Types].xml', Buffer.from('<Types/>')],
      ['3D/3dmodel.model', Buffer.from('<model/>')],
      ['Metadata/thumbnail.png', png],
      ['Metadata/thumbnail.png', Buffer.alloc(4 * 1024 * 1024 + 1)],
    ]));
    expect(await read3mfThumbnail(duplicate)).toEqual({ mimeType: 'image/png', bytes: png });
    const second = await scan(indexer);
    expect(second.status).toBe('partial');
    const [validAsset] = await db.select().from(schema.assets).where(eq(schema.assets.relativePath,
      `${prefix}/Category/Sub/Project/valid.3mf`));
    const [version] = await db.select().from(schema.assetVersions).where(eq(schema.assetVersions.id,
      validAsset.currentVersionId!));
    expect(version.thumbnailEntry).toBe('Metadata/thumbnail.png');
  });

  it('reads 3MF previews from the supplied open handle even if its old path is replaced', async () => {
    await fixture('Category/Sub/Project/broken.3mf', 'not a zip');
    const broken = join(root, prefix, 'Category/Sub/Project/broken.3mf');
    const invalidHandle = await open(broken, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      await expect(read3mfThumbnailFromHandle(invalidHandle)).rejects.toBeInstanceOf(Invalid3mfError);
      expect((await invalidHandle.stat()).size).toBeGreaterThan(0);
    } finally {
      await invalidHandle.close();
    }
    const png = await thumbnailFixture();
    const file = join(root, prefix, 'Category/Sub/Project/valid.3mf');
    await writeFile(file, zipFixture({
      '[Content_Types].xml': Buffer.from('<Types/>'),
      '3D/3dmodel.model': Buffer.from('<model/>'),
      'Metadata/thumbnail.png': png,
    }));
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      await rename(file, `${file}.moved`);
      await writeFile(file, 'replacement is not a zip');
      expect(await read3mfThumbnailFromHandle(handle)).toEqual({ mimeType: 'image/png', bytes: png });
      expect((await handle.stat()).size).toBeGreaterThan(png.length);
      await expect(read3mfThumbnail(file)).rejects.toBeInstanceOf(Invalid3mfError);
    } finally {
      await handle.close();
    }
  });

  it('persists image validation errors while retaining malformed covers and healthy mesh assets', async () => {
    await fixture('Category/Sub/Project/model.stl', 'mesh bytes');
    await fixture('Category/Sub/Project/cover.png', '<html>not an image</html>');
    const indexer = createLibraryIndexer({ db, root });
    const result = await scan(indexer);
    expect(result.status).toBe('partial');
    const [project] = await db.select().from(schema.projects)
      .where(eq(schema.projects.relativePath, `${prefix}/Category/Sub/Project`));
    expect(project.previewAssetId).toBeNull();
    const assets = await db.select().from(schema.assets).where(eq(schema.assets.projectId, project.id));
    expect(assets).toHaveLength(2);
    const cover = assets.find((asset) => asset.name === 'cover.png')!;
    const model = assets.find((asset) => asset.name === 'model.stl')!;
    const [badVersion] = await db.select().from(schema.assetVersions)
      .where(eq(schema.assetVersions.id, cover.currentVersionId!));
    const [goodVersion] = await db.select().from(schema.assetVersions)
      .where(eq(schema.assetVersions.id, model.currentVersionId!));
    expect(badVersion.validationError).toContain('Image header');
    expect(goodVersion.validationError).toBeNull();
    expect(await readFile(join(root, cover.relativePath), 'utf8')).toBe('<html>not an image</html>');
    expect((await scan(indexer)).status).toBe('partial');
    expect(await db.select().from(schema.assetVersions)).toHaveLength(2);
  });

  it('rejects overlapping rescans without starting a second run', async () => {
    await fixture('Category/Sub/Project/model.stl');
    const indexer = createLibraryIndexer({ db, root });
    const first = indexer.rescan();
    await expect(indexer.rescan()).rejects.toBeInstanceOf(ScanInProgressError);
    runIds.push((await first).id);
    expect(indexer.getStatus()).toMatchObject({ running: false, lastScan: { status: 'succeeded' } });
  });

  it('only reconciles interrupted runs after a separate worker loses the coordinator lock', async () => {
    const indexer = createLibraryIndexer({ db, root });
    const worker = await pool.connect();
    const id = randomUUID();
    runIds.push(id);
    try {
      await worker.query('SELECT pg_advisory_lock($1)', [libraryMutationLock]);
      await worker.query("INSERT INTO scan_runs (id,status,started_at) VALUES ($1,'running',now() - interval '7 days')", [id]);
      expect(await indexer.reconcileInterruptedScans()).toBe(false);
      await expect(indexer.rescan()).rejects.toBeInstanceOf(ScanInProgressError);
      expect((await worker.query('SELECT status,finished_at FROM scan_runs WHERE id=$1', [id])).rows[0])
        .toEqual({ status: 'running', finished_at: null });
    } finally { worker.release(true); }
    await expect.poll(() => indexer.reconcileInterruptedScans()).toBe(true);
    expect(await indexer.reconcileInterruptedScans()).toBe(false);
    expect((await pool.query(`SELECT status,finished_at,errors_count,code FROM scan_runs r
      JOIN scan_errors e ON e.run_id=r.id WHERE r.id=$1`, [id])).rows)
      .toEqual([{ status: 'failed', finished_at: expect.any(Date), errors_count: 1, code: 'SCAN_INTERRUPTED' }]);
  });

  it('reconciles even a recent orphan before a new scan starts', async () => {
    const id = randomUUID();
    runIds.push(id);
    await db.insert(schema.scanRuns).values({ id, status: 'running' });
    await fixture('Category/Sub/Project/model.stl');
    expect((await scan(createLibraryIndexer({ db, root }))).status).toBe('succeeded');
    expect((await db.select().from(schema.scanRuns).where(eq(schema.scanRuns.id, id)))[0])
      .toMatchObject({ status: 'failed', finishedAt: expect.any(Date), errorsCount: 1 });
  });

  it('allows an intentional empty-root reconciliation only with explicit opt-in', async () => {
    await fixture('Category/Sub/Project/model.stl');
    const cautious = createLibraryIndexer({ db, root });
    await scan(cautious);
    const [project] = await db.select().from(schema.projects)
      .where(eq(schema.projects.relativePath, `${prefix}/Category/Sub/Project`));
    await rm(join(root, prefix), { recursive: true });
    await mkdir(join(root, 'lost+found'));
    expect((await scan(cautious)).status).toBe('partial');
    expect((await db.select().from(schema.projects).where(eq(schema.projects.id, project.id)))[0].missingAt).toBeNull();
    const [asset] = await db.select().from(schema.assets).where(eq(schema.assets.projectId, project.id));
    expect(asset.missingAt).toBeNull();
    const intentional = createLibraryIndexer({ db, root, allowEmptyLibrary: true });
    expect((await scan(intentional)).status).toBe('succeeded');
    expect((await db.select().from(schema.projects).where(eq(schema.projects.id, project.id)))[0].missingAt)
      .toBeInstanceOf(Date);
  });

  it('honors an explicit child project inside a recognized parent project', async () => {
    await fixture('Category/Sub/Parent/model.stl');
    await fixture('Category/Sub/Parent/Child/part.stl');
    const indexer = createLibraryIndexer({ db, root });
    await scan(indexer);
    await db.insert(schema.projectBoundaryOverrides).values({
      relativePath: `${prefix}/Category/Sub/Parent/Child`, kind: 'project',
    });
    expect((await scan(indexer)).status).toBe('succeeded');
    const [child] = await db.select().from(schema.projects)
      .where(eq(schema.projects.relativePath, `${prefix}/Category/Sub/Parent/Child`));
    const [asset] = await db.select().from(schema.assets)
      .where(eq(schema.assets.relativePath, `${prefix}/Category/Sub/Parent/Child/part.stl`));
    expect(asset.projectId).toBe(child.id);
  });

  it('clears a preferred preview when an explicit boundary moves its asset into a child project', async () => {
    await fixture('Category/Sub/Parent/model.stl', 'parent model');
    await fixture('Category/Sub/Parent/Child/cover.png', Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScL/nwAAAABJRU5ErkJggg==',
      'base64',
    ));
    const indexer = createLibraryIndexer({ db, root });
    expect((await scan(indexer)).status).toBe('succeeded');
    const [parent] = await db.select().from(schema.projects)
      .where(eq(schema.projects.relativePath, `${prefix}/Category/Sub/Parent`));
    const [cover] = await db.select().from(schema.assets)
      .where(eq(schema.assets.relativePath, `${prefix}/Category/Sub/Parent/Child/cover.png`));
    expect(parent.previewAssetId).toBe(cover.id);
    await db.insert(schema.projectBoundaryOverrides).values({
      relativePath: `${prefix}/Category/Sub/Parent/Child`, kind: 'project',
    });
    expect((await scan(indexer)).status).toBe('succeeded');
    expect((await db.select().from(schema.projects).where(eq(schema.projects.id, parent.id)))[0].previewAssetId)
      .toBeNull();
    const [child] = await db.select().from(schema.projects)
      .where(eq(schema.projects.relativePath, `${prefix}/Category/Sub/Parent/Child`));
    expect((await db.select().from(schema.assets).where(eq(schema.assets.id, cover.id)))[0].projectId)
      .toBe(child.id);
  });
});
