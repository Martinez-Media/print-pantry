import { randomUUID } from 'node:crypto';
import { open, rm } from 'node:fs/promises';
import { inflateRawSync } from 'node:zlib';
import { read3mfGeometryFromHandle } from '@print-pantry/indexer';
import { expect, it } from 'vitest';
import { fixtureZip } from './import-fixture.js';
import { IntakeError } from './import-storage.js';
import { studioExport } from './studio-export.js';

type Source = Parameters<typeof studioExport>[0][number];
const profile = { nozzle: .2, layerHeight: .08, jobName: 'PP-1234abcd' };

async function withFile(bytes: Buffer, use: (file: Source) => Promise<void>, name = 'part.3mf') {
  const path = `.pp-studio-${randomUUID()}`;
  const handle = await open(path, 'wx+');
  try {
    await handle.writeFile(bytes);
    await use({ handle, name, size: bytes.length, count: 1, colors: [] });
    expect((await handle.stat()).size).toBe(bytes.length);
  } finally {
    await handle.close();
    await rm(path);
  }
}

function unpack(archive: Buffer) {
  const parts = new Map<string, string>();
  for (let i = 0; archive.readUInt32LE(i) === 0x04034b50;) {
    const start = i + 30 + archive.readUInt16LE(i + 26);
    const end = start + archive.readUInt32LE(i + 18);
    parts.set(archive.toString('utf8', i + 30, start), inflateRawSync(archive.subarray(start, end)).toString());
    i = end;
  }
  return parts;
}

const mesh = `<object id="1" type="model"><mesh><vertices>
  <vertex x="0" y="0" z="0"/><vertex x="2" y="0" z="0"/><vertex x="0" y="2" z="0"/>
  </vertices><triangles><triangle v1="0" v2="1" v3="2" paint_color="481"/></triangles></mesh></object>`;
const component = '<component p:path="/3D/Objects/part.model" objectid="1" transform="2 0 0 0 2 0 0 0 1 4 0 0"/>';
const project = 'Metadata/project_settings.config';
const config = 'Metadata/model_settings.config';
const root = '3D/3dmodel.model';
const geometry = '3D/Objects/part.model';

function source(model = mesh, extra: Parameters<typeof fixtureZip>[0] = [], components = component) {
  return fixtureZip([
    { name: '[Content_Types].xml', bytes: Buffer.from('<Types/>') },
    { name: root, bytes: Buffer.from(`<model xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06">
      <metadata name="Application">BambuStudio-02.00.00.00</metadata><metadata name="Designer">Owner &amp; maker</metadata>
      <resources><object id="2"><components>${components}</components></object></resources>
      <build><item objectid="2" transform="0 1 0 -1 0 0 0 0 1 10 1 0"/></build></model>`) },
    { name: geometry, bytes: Buffer.from(`<model><resources>${model}</resources><build/></model>`), compressed: true },
    { name: project, bytes: Buffer.from(JSON.stringify({ filament_colour: ['#111111', '#222222', '#333333'],
      filament_type: ['PLA', 'PETG', 'PLA'], machine_start_gcode: 'untrusted', post_process: 'untrusted' })) },
    { name: config, bytes: Buffer.from(`<config><object id="2"><metadata key="extruder" value="2"/>
      <part id="1" subtype="normal_part"><metadata key="source_file" value="untrusted"/>
      <metadata key="name" value="Handle &amp; stem"/></part></object>
      <plate><metadata key="plater_id" value="1"/><metadata key="gcode_file" value="untrusted"/></plate></config>`) },
    { name: 'Metadata/plate_1.gcode', bytes: Buffer.from('untrusted') },
    { name: 'Metadata/plate_1.png', bytes: Buffer.from('untrusted') },
    { name: '_rels/.rels', bytes: Buffer.from('untrusted') },
    ...extra,
  ]);
}

it('recolors a painted viewer slot by logical filament, preserves components and removes old toolpaths and scripts', async () => {
  await withFile(source(), async file => {
    const before = await read3mfGeometryFromHandle(file.handle, true);
    expect(before.colors?.palette.map(c => c.filament)).toEqual([2, 1]);
    file.colors = [{ slot: 0, hex: '#abcdef' }];
    const result = await studioExport([file], profile);
    const parts = unpack(result);
    expect([...parts.values()].join('')).not.toContain('untrusted');
    expect(parts.has('Metadata/plate_1.gcode')).toBe(false);
    expect(parts.has('Metadata/plate_1.png')).toBe(false);
    expect(parts.get(root)).toContain(component);
    expect(parts.get(root)).toContain('Owner &amp; maker');
    expect(parts.get(geometry)).toContain(mesh);
    expect(parts.get('3D/_rels/3dmodel.model.rels')).toContain('/3D/Objects/part.model');
    expect(JSON.parse(parts.get(project)!)).toMatchObject({
      nozzle_diameter: ['0.2'], printer_settings_id: 'Bambu Lab X1 Carbon 0.2 nozzle', layer_height: '0.08',
      filament_colour: ['#111111', '#ABCDEF', '#333333'], filament_type: ['PLA', 'PETG', 'PLA'],
    });
    await withFile(result, async output => {
      const after = await read3mfGeometryFromHandle(output.handle, true);
      expect(after.triangles).toEqual(before.triangles);
      expect(after.colors?.palette.map(c => c.hex)).toEqual(['#ABCDEF', '#111111']);
    });
  });
});

it('rejects conflicts with a shared filament, including unselected original parts', async () => {
  const unpainted = mesh.replace(' paint_color="481"', '');
  const parts = source(unpainted + unpainted.replace('id="1"', 'id="3"'), [],
    component + component.replace('objectid="1"', 'objectid="3"'));
  await withFile(parts, async file => {
    file.colors = [{ slot: 0, hex: '#abcdef' }];
    await expect(studioExport([file], profile)).rejects.toThrow(/sharing filament 2/);
    file.colors.push({ slot: 1, hex: '#ABCDEF' });
    expect(JSON.parse(unpack(await studioExport([file], profile)).get(project)!).filament_colour[1]).toBe('#ABCDEF');
  });
});

it('refuses unsafe, ambiguous or damaged source data and unsupported copy counts', async () => {
  for (const bytes of [
    source(mesh, [{ name: 'Metadata/PROJECT_settings.config', bytes: Buffer.from('{}') }]),
    source(mesh, [{ name: '3D/Objects/corrupt.model', bytes: Buffer.from('<model/>'), badCrc: true }]),
    source(mesh.replace('481', '1')),
    source(mesh, [], component.replace('objectid="1"', 'objectid="1" printable="0"')),
    source(mesh.replace('<mesh>', '<mesh><script/>')),
    source(mesh, [{ name: '../escape', bytes: Buffer.from('bad') }]),
  ]) {
    await withFile(bytes, async file => { await expect(studioExport([file], profile)).rejects.toThrow(IntakeError); });
  }
  await withFile(source(), async file => {
    await expect(studioExport([{ ...file, count: 2 }], profile)).rejects.toThrow(/one 3MF/);
    await expect(studioExport([file], { ...profile, layerHeight: .28 })).rejects.toThrow(/compatible/);
    await expect(studioExport([{ ...file, colors: [{ slot: 3, hex: '#000000' }] }], profile)).rejects.toThrow(/slot/);
  });
});

it('groups named STL solids into one object, then places its copies and a binary STL without overlap', async () => {
  const solid = (x: number) => `solid A & B\nfacet normal 0 0 1\nouter loop\nvertex ${x} 0 -1\nvertex ${x + 1} 0 -1\nvertex ${x} 1 -1\nendloop\nendfacet\nendsolid\n`;
  const binary = Buffer.alloc(134);
  binary.writeUInt32LE(1, 80);
  binary.writeFloatLE(1, 108);
  binary.writeFloatLE(1, 124);
  await withFile(Buffer.from(solid(0) + solid(4)), async file => {
    await withFile(binary, async second => {
      file.colors = [{ slot: 1, hex: '#123456' }, { slot: 0, hex: '#FEDCBA' }];
      file.count = 2;
      second.colors = [{ slot: 0, hex: '#123456', material: 'PETG' }];
      const output = await studioExport([file, second], { ...profile, nozzle: .4, layerHeight: .16 });
      const parts = unpack(output);
      expect(parts.get(config)).toContain('A &amp; B');
      expect(parts.get(root)).toContain('PP-1234abcd');
      expect(JSON.parse(parts.get(project)!)).toMatchObject({
        filament_type: ['PLA', 'PLA', 'PETG'], filament_colour: ['#FEDCBA', '#123456', '#123456'],
        print_settings_id: '0.16mm Optimal @BBL X1C',
      });
      await withFile(output, async result => {
        const { colors, triangles } = await read3mfGeometryFromHandle(result.handle, true);
        expect(colors?.palette.map(c => c.filament)).toEqual([1, 2, 1, 2, 3]);
        expect(triangles.map(t => t[0][0])).toEqual([5, 9, 15, 19, 25]);
        expect(triangles.every(t => t[0][2] === 0)).toBe(true);
      });
    }, 'second.stl');
  }, 'first.STL');
});

it('does not silently drop invalid binary STL facets during conversion', async () => {
  const bytes = Buffer.alloc(184);
  bytes.writeUInt32LE(2, 80);
  bytes.writeFloatLE(NaN, 146);
  await withFile(bytes, async file => {
    await expect(studioExport([file], profile)).rejects.toThrow(/invalid binary/);
  }, 'part.stl');
});
