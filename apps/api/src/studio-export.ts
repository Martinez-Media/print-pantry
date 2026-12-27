import type { FileHandle } from 'node:fs/promises';
import type { Readable } from 'node:stream';
import { promisify } from 'node:util';
import { crc32, deflateRaw } from 'node:zlib';
import { previewColors } from '@print-pantry/contracts';
import { read3mfGeometryFromHandle } from '@print-pantry/indexer';
import { SaxesParser } from 'saxes';
import yauzl, { type Entry, type ZipFile } from 'yauzl';
import { IntakeError, pathKey, portablePath } from './import-storage.js';
import { binaryStlCount, readStlGeometry, type Triangle } from './mesh-preview.js';

type Source = {
  handle: FileHandle; size: number; name: string; count: number;
  colors: { slot: number; hex: string; material?: string | null }[];
};
type Profile = { nozzle: number; layerHeight: number; jobName: string };
type Filament = { hex: string; material: string };
const modelPath = '3D/3dmodel.model';
const projectPath = 'Metadata/project_settings.config';
const configPath = 'Metadata/model_settings.config';
const mb = 1024 ** 2;
const xml = '<?xml version="1.0" encoding="UTF-8"?>';
const core = 'http://schemas.microsoft.com/3dmanufacturing/core/2015/02';
const production = 'http://schemas.microsoft.com/3dmanufacturing/production/2015/06';
const compress = promisify(deflateRaw);
const filamentIds = new Map([
  ['PLA', 'GFL99'], ['PETG', 'GFG99'], ['ABS', 'GFB99'], ['ASA', 'GFB98'],
  ['PC', 'GFC99'], ['PA', 'GFN99'], ['TPU', 'GFU99'], ['PETG-CF', 'GFG50'],
]);

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new IntakeError(message, 422);
}

function escape(value: string) {
  check(!/[\p{Cc}\uFFFE\uFFFF]/u.test(value), 'A 3MF name or setting contains invalid characters.');
  return value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function modelHeader(jobName: string, external: boolean) {
  // Studio only reads project settings in Bambu mode, selected by the Application marker.
  return `${xml}<model unit="millimeter" xml:lang="en-US" xmlns="${core}" xmlns:BambuStudio="http://schemas.bambulab.com/package/2021" xmlns:p="${production}"${external ? ' requiredextensions="p"' : ''}>` +
    '<metadata name="Application">BambuStudio-02.00.00.00</metadata><metadata name="BambuStudio:3mfVersion">1</metadata>' +
    `<metadata name="Title">${escape(jobName)}</metadata>`;
}

function relationships(paths: string[]) {
  return `${xml}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    paths.map((name, i) => `<Relationship Target="/${name}" Id="rel-${i + 1}" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/>`).join('') +
    '</Relationships>';
}

// All names, sizes and offsets are bounded well below classic ZIP limits. Do not
// forward source ZIP headers or extra fields, even for unchanged mesh parts.
async function archive(parts: Map<string, string>) {
  const files: Buffer[] = [], directory: Buffer[] = [];
  let offset = 0;
  for (const [path, text] of parts) {
    const name = Buffer.from(path), bytes = Buffer.from(text), data = await compress(bytes);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(33, 12); // 1980-01-01
    local.writeUInt32LE(crc32(bytes), 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(bytes.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50);
    central.writeUInt16LE(20, 4);
    local.copy(central, 6, 4);
    central.writeUInt32LE(offset, 42);
    files.push(local, name, data);
    directory.push(central, name);
    offset += local.length + name.length + data.length;
  }
  const index = Buffer.concat(directory), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(parts.size, 8);
  end.writeUInt16LE(parts.size, 10);
  end.writeUInt32LE(index.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...files, index, end]);
}

async function readPart(zip: ZipFile, entry: Entry) {
  const stream = await new Promise<Readable>((resolve, reject) => {
    zip.openReadStream(entry, (error, input) => error || !input ? reject(error) : resolve(input));
  });
  const data = Buffer.alloc(entry.uncompressedSize);
  let offset = 0;
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    check(offset + chunk.length <= data.length, '3MF entry exceeds its declared size.');
    offset += chunk.copy(data, offset);
  }
  check(offset === data.length && crc32(data) === entry.crc32, '3MF checksum mismatch. Obtain a fresh project.');
  return new TextDecoder('utf-8', { fatal: true }).decode(data);
}

async function readPackage(handle: FileHandle) {
  // zip.close() would release the caller's descriptor. Use only positioned reads.
  const zip = await new Promise<ZipFile>((resolve, reject) => {
    yauzl.fromFd(handle.fd, { autoClose: false, lazyEntries: true, strictFileNames: true, validateEntrySizes: true },
      (error, file) => error || !file ? reject(error) : resolve(file));
  });
  check(zip.entryCount <= 4096, 'This 3MF contains too many entries.');
  const paths = new Set<string>(), entries: Entry[] = [];
  let bytes = 0, names = 0;
  await new Promise<void>((resolve, reject) => {
    zip.once('error', reject);
    zip.once('end', resolve);
    zip.on('entry', (entry: Entry) => {
      try {
        const dir = entry.fileName.endsWith('/');
        const path = portablePath(dir ? entry.fileName.slice(0, -1) : entry.fileName);
        names += Buffer.byteLength(path);
        check(names <= mb, '3MF archive names exceed the metadata limit.');
        const mode = entry.externalFileAttributes >>> 16 & 0o170000;
        check(!paths.has(pathKey(path)) && !(entry.generalPurposeBitFlag & 1) &&
          (!mode || mode === (dir ? 0o040000 : 0o100000)), 'Unsafe or duplicate 3MF entry.');
        paths.add(pathKey(path));
        if (!dir && /^3D\/.+\.model$/i.test(path)) {
          check(path === modelPath || /^3D\/Objects\/[a-zA-Z0-9_.-]+\.model$/.test(path), 'Unsupported 3MF model path.');
          bytes += entry.uncompressedSize;
          check(bytes <= 32 * mb && entries.length < 512, '3MF geometry exceeds export limits.');
          entries.push(entry);
        } else if (path === projectPath || path === configPath || path === '[Content_Types].xml') {
          check(!dir && entry.uncompressedSize <= mb, 'Invalid or oversized 3MF configuration.');
          entries.push(entry);
        } else if (/^metadata\/(?:project|model)_settings\.config$/i.test(path)) {
          throw new IntakeError('Unsupported 3MF settings path.', 422);
        }
        zip.readEntry();
      } catch (error) { reject(error); }
    });
    zip.readEntry();
  });
  const parts = new Map<string, string>();
  for (const entry of entries) parts.set(entry.fileName, await readPart(zip, entry));
  check(parts.has(modelPath) && parts.has(projectPath) && /<Types\b/.test(parts.get('[Content_Types].xml') ?? ''),
    'Choose a Bambu Studio project with model geometry and project settings.');
  return parts;
}

function parser() {
  const reader = new SaxesParser();
  const reject = () => { throw new IntakeError('Invalid or unsupported XML in the 3MF project.', 422); };
  reader.on('doctype', reject);
  reader.on('processinginstruction', reject);
  reader.on('error', reject);
  return reader;
}

const modelTags: Record<string, string> = {
  model: '', metadata: 'model', resources: 'model', object: 'resources', mesh: 'object',
  vertices: 'mesh', vertex: 'vertices', triangles: 'mesh', triangle: 'triangles',
  components: 'object', component: 'components', build: 'model', item: 'build',
};

function cleanModel(text: string, title: string, paths: string[], root: boolean) {
  const reader = parser(), stack: string[] = [];
  let geometryStart = -1, geometryEnd = -1, attribution = '', credit = '', build = false;
  reader.on('opentagstart', ({ name }) => {
    if (name === 'resources') geometryStart = text.lastIndexOf('<', reader.position - 1);
  });
  reader.on('opentag', ({ name, attributes: a }) => {
    check(Object.hasOwn(modelTags, name) && modelTags[name] === (stack.at(-1) ?? ''),
      'Only Bambu mesh and component projects without textures or material extensions are supported.');
    stack.push(name);
    if (name === 'model') {
      check((!a.unit || a.unit === 'millimeter') && (!a.requiredextensions || a.requiredextensions === 'p') &&
        (!a.xmlns || a.xmlns === core) && (!a['xmlns:p'] || a['xmlns:p'] === production),
      'Unsupported 3MF units or required extensions.');
    } else if (name === 'metadata') {
      check(geometryStart < 0, 'Unexpected 3MF model metadata.');
      credit = ['Copyright', 'CopyRight', 'License', 'Designer', 'Author'].includes(a.name) ? a.name : '';
      if (credit) attribution += `<metadata name="${credit}">`;
    } else {
      if (name === 'resources') check(geometryEnd < 0, 'Duplicate 3MF resources.');
      if (name === 'build') {
        check(geometryStart >= 0 && !build, 'Missing resources or duplicate 3MF build.');
        build = true;
      }
      if (name === 'object' || name === 'component' || name === 'item') {
        const id = name === 'object' ? a.id : a.objectid;
        check(/^[1-9]\d{0,8}$/.test(id), 'Invalid 3MF object ID.');
      }
      for (const [key, value] of Object.entries(a)) {
        if (key === 'p:path') {
          check(root && name === 'component' && value.startsWith('/') && paths.includes(value.slice(1)),
            'Unsupported external 3MF component. Save a self-contained project in Studio.');
        } else if (key.startsWith('paint_')) {
          check(/^paint_(color|supports|seam|fuzzy_skin)$/.test(key) && /^[a-f\d]{1,4096}$/i.test(value), 'Unsupported 3MF paint data.');
        } else check(/^(id|objectid|type|name|partnumber|p:UUID|transform|printable|x|y|z|v1|v2|v3)$/.test(key),
          'Unsupported attribute or material data in 3MF geometry.');
      }
    }
  });
  const addText = (s: string) => {
    check(stack.at(-1) === 'metadata' || !s.trim(), 'Unexpected data inside 3MF geometry.');
    if (credit) attribution += escape(s.replace(/[\n\r\t]/g, ' '));
  };
  reader.on('text', addText);
  reader.on('cdata', addText);
  reader.on('closetag', ({ name }) => {
    stack.pop();
    if (name === 'resources' || name === 'build') geometryEnd = reader.position;
    if (name === 'metadata' && credit) { attribution += '</metadata>'; credit = ''; }
  });
  reader.write(text).close();
  check(geometryStart >= 0 && geometryEnd > geometryStart && (!root || build) && text.startsWith('<resources', geometryStart),
    'Invalid 3MF resources.');
  return modelHeader(title, paths.length > 0) + attribution + text.slice(geometryStart, geometryEnd) + '</model>';
}

function metadata(key: string, value: string | number) {
  return `<metadata key="${key}" value="${escape(String(value))}"/>`;
}

function numericList(value: string, length: number) {
  const items = value.trim().split(/\s+/, length + 1);
  check(items.length === length && items.every(v => v && Math.abs(Number(v)) <= 1e9), 'Invalid 3MF placement or transform.');
}

// Retain only part identity, transforms and placement. Never pass through source
// paths, plate toolpaths, printer commands or per-object process overrides.
function cleanConfig(text: string, filaments: number) {
  const reader = parser(), tags: string[] = [], out = [xml];
  const ids = new Set<string>();
  let object = '', plate = 0, plateId = false;
  const extruders = new Set<string>();
  let subject = '';
  reader.on('opentag', ({ name, attributes: a }) => {
    const parent = tags.at(-1);
    tags.push(name);
    check(tags.length <= 8 && (parent !== undefined || name === 'config'), 'Invalid 3MF model settings.');
    if (name === 'metadata') {
      const keys = parent === 'plate' ? ['plater_id', 'plater_name'] : parent === 'model_instance' ?
        ['object_id', 'instance_id', 'identify_id'] : ['name', 'extruder', 'matrix'];
      check(parent && ['plate', 'model_instance', 'object', 'part'].includes(parent), 'Unsupported 3MF metadata.');
      if (keys.includes(a.key)) {
        check(typeof a.value === 'string', 'Missing 3MF setting value.');
        if (a.key === 'extruder') {
          check(!extruders.has(subject) && /^(0|[1-9]\d?)$/.test(a.value) && Number(a.value) <= filaments,
            'Invalid or ambiguous part filament number.');
          extruders.add(subject);
        }
        if (a.key === 'matrix') numericList(a.value, 16);
        if (a.key === 'plater_id') {
          check(!plateId && a.value === String(plate), '3MF plate IDs must be sequential.');
          plateId = true;
        }
        if (parent === 'model_instance') check(/^\d{1,10}$/.test(a.value) && Number(a.value) <= 0xffffffff, 'Invalid plate instance.');
        out.push(metadata(a.key, a.value));
      }
    } else if (name === 'object' || name === 'part') {
      if (name === 'object') object = a.id;
      const key = name === 'object' ? object : `${object}:${a.id}`;
      check(parent === (name === 'object' ? 'config' : 'object') && /^[1-9]\d{0,8}$/.test(a.id) && !ids.has(key),
        'Missing or ambiguous 3MF object or part ID.');
      ids.add(key);
      subject = key;
      check(!a.subtype || a.subtype === 'normal_part',
        'This project contains unsupported modifier volumes. Prepare it directly in Studio.');
      out.push(`<${name} id="${a.id}"${name === 'part' ? ` subtype="${a.subtype || 'normal_part'}"` : ''}>`);
    } else if (name === 'assemble_item') {
      check(parent === 'assemble' && /^[1-9]\d{0,8}$/.test(a.object_id) &&
        /^\d{1,6}$/.test(a.instance_id ?? a.volume_id) && a.transform, 'Invalid assembly item.');
      numericList(a.transform, 12);
      if (a.offset) numericList(a.offset, 3);
      out.push('<assemble_item');
      for (const key of ['object_id', 'instance_id', 'volume_id', 'transform', 'offset']) {
        if (a[key]) out.push(` ${key}="${escape(a[key])}"`);
      }
      out.push('/>');
    } else if (name !== 'mesh_stat') {
      check((name === 'config' && !parent) || (name === 'model_instance' && parent === 'plate') ||
        (['plate', 'assemble'].includes(name) && parent === 'config'), 'Unsupported Bambu model settings.');
      if (name === 'plate') { plate++; plateId = false; }
      out.push(`<${name}>`);
    }
  });
  reader.on('closetag', ({ name }) => {
    tags.pop();
    if (name === 'part') subject = object;
    if (name === 'plate') check(plateId, 'Missing 3MF plate ID.');
    if (!['metadata', 'mesh_stat', 'assemble_item'].includes(name)) out.push(`</${name}>`);
  });
  reader.write(text).close();
  return out.join('');
}

function choices(file: Source, length: number) {
  const result = new Map<number, Source['colors'][number]>();
  for (const color of file.colors) {
    check(Number.isInteger(color.slot) && color.slot >= 0 && color.slot < length && !result.has(color.slot) &&
      /^#[a-f\d]{6}$/i.test(color.hex), 'Invalid or repeated color slot. Review the model colors.');
    result.set(color.slot, { ...color, hex: color.hex.toUpperCase() });
  }
  return result;
}

async function bambu(file: Source, profile: Profile, parts: Map<string, string>) {
  check(file.count === 1, 'Prepare one 3MF set at a time. Duplicate plates in Studio.');
  const source = await readPackage(file.handle);
  const settings = JSON.parse(source.get(projectPath)!);
  const list: unknown = settings?.filament_colour;
  check(Array.isArray(list) && list.length > 0 && list.length <= 16 &&
    list.every(hex => typeof hex === 'string' && /^#[a-f\d]{6}([a-f\d]{2})?$/i.test(hex)),
  'The Bambu project needs 1–16 valid filament colors.');
  const types: unknown = settings.filament_type;
  check(types === undefined || (Array.isArray(types) && types.length === list.length && types.every(t => typeof t === 'string')),
    'The project filament types do not match its color list.');
  const filaments: Filament[] = list.map((hex, i) => ({ hex: hex.toUpperCase(), material: Array.isArray(types) ? types[i] : 'PLA' }));
  const { colors, sampled } = await read3mfGeometryFromHandle(file.handle, true);
  check(colors && !colors.approximate && !sampled, 'Cannot map sampled or approximate 3MF colors safely. Prepare this model in Studio.');
  const paths = [...source.keys()].filter(name => name.startsWith('3D/Objects/'));
  if (paths.length) parts.set('3D/_rels/3dmodel.model.rels', relationships(paths));
  for (const name of [modelPath, ...paths]) {
    parts.set(name, cleanModel(source.get(name)!, profile.jobName, paths, name === modelPath));
  }
  if (source.has(configPath)) parts.set(configPath, cleanConfig(source.get(configPath)!, list.length));

  const overrides = choices(file, colors.palette.length);
  const assigned = new Map<number, Filament>();
  for (const [slot, color] of colors.palette.entries()) {
    const id = color.filament;
    check(id && filaments[id - 1], 'A 3MF part has no matching logical filament. Review it in Studio.');
    const override = overrides.get(slot);
    const hex = override?.hex ?? color.hex;
    const material = (override?.material ?? filaments[id - 1].material).toUpperCase();
    check(!types || material === filaments[id - 1].material.toUpperCase(), 'Requested material differs from the source filament.');
    const previous = assigned.get(id);
    check(!previous || (previous.hex === hex && previous.material === material),
      `Parts sharing filament ${id} need the same color and material. Split the filament in Studio first.`);
    assigned.set(id, { hex, material });
  }
  for (const [id, value] of assigned) filaments[id - 1] = { ...value, hex: value.hex + filaments[id - 1].hex.slice(7) };
  return filaments;
}

function mesh(id: number, triangles: Triangle[]) {
  const indices = new Map<string, number>(), vertices: string[] = [], faces: string[] = [];
  for (const triangle of triangles) {
    const [a, b, c] = triangle.map(point => {
      const key = point.join(' ');
      let index = indices.get(key);
      if (index === undefined) {
        index = indices.size;
        indices.set(key, index);
        vertices.push(`<vertex x="${point[0]}" y="${point[1]}" z="${point[2]}"/>`);
      }
      return index;
    });
    faces.push(`<triangle v1="${a}" v2="${b}" v3="${c}"/>`);
  }
  return `<object id="${id}" type="model"><mesh><vertices>${vertices.join('')}</vertices>` +
    `<triangles>${faces.join('')}</triangles></mesh></object>`;
}

async function stls(files: Source[], profile: Profile, parts: Map<string, string>) {
  const filaments: Filament[] = [], objects: string[] = [], build: string[] = [], config: string[] = [], instances: string[] = [];
  let id = 0, faces = 0, modelBytes = 0, x = 5, y = 30, row = 0;
  for (const file of files) {
    const { triangles, colors } = await readStlGeometry(file.handle, file.size, true);
    faces += triangles.length * file.count;
    check(!colors?.approximate && faces <= 250_000, 'STL set exceeds the color or triangle export limit.');
    // The preview deliberately discards non-finite faces. Never export a partial mesh.
    const header = Buffer.alloc(84);
    check((await file.handle.read(header, 0, header.length, 0)).bytesRead === header.length, 'Incomplete STL header.');
    const binary = binaryStlCount(header, file.size);
    if (binary !== undefined) check(binary === triangles.length, 'STL has invalid binary facets.');
    else {
      const bytes = Buffer.alloc(file.size);
      const { bytesRead } = await file.handle.read(bytes, 0, bytes.length, 0);
      const text = bytes.toString();
      check(bytesRead === bytes.length && text.match(/\bvertex\b/gi)?.length === triangles.length * 3 &&
        (!/\bfacet\b/i.test(text) || text.match(/\bfacet\b/gi)?.length === triangles.length),
        'STL has invalid or incomplete vertices.');
    }
    const palette = colors?.palette ?? [{ label: file.name, hex: previewColors[0] }];
    const overrides = choices(file, palette.length);
    const solids = palette.map(() => [] as Triangle[]);
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    for (const [i, triangle] of triangles.entries()) {
      solids[colors?.slots[i] ?? 0].push(triangle);
      for (const point of triangle) for (let axis = 0; axis < 3; axis++) {
        min[axis] = Math.min(min[axis], point[axis]);
        max[axis] = Math.max(max[axis], point[axis]);
      }
    }
    const parent = ++id, components: string[] = [];
    config.push(`<object id="${parent}">`, metadata('name', file.name));
    for (const [slot, solid] of solids.entries()) {
      const color = overrides.get(slot), hex = color?.hex ?? palette[slot].hex;
      const material = (color?.material ?? 'PLA').toUpperCase();
      let extruder = filaments.findIndex(f => f.hex === hex && f.material === material) + 1;
      if (!extruder) extruder = filaments.push({ hex, material });
      check(extruder <= 16, 'Choose at most 16 distinct STL filaments.');
      const part = mesh(++id, solid);
      modelBytes += Buffer.byteLength(part);
      check(modelBytes <= 32 * mb, 'STL set exceeds the 3MF geometry size limit.');
      objects.push(part);
      components.push(`<component objectid="${id}"/>`);
      config.push(`<part id="${id}" subtype="normal_part">`, metadata('name', palette[slot].label), metadata('extruder', extruder), '</part>');
    }
    objects.push(`<object id="${parent}" type="model"><components>${components.join('')}</components></object>`);
    config.push('</object>');
    // Translate each whole STL, not each solid. Leave room for the X1C's front exclusion zone.
    const [width, depth, height] = max.map((v, i) => v - min[i]);
    for (let i = 0; i < file.count; i++) {
      if (x + width > 251) { x = 5; y += row + 5; row = 0; }
      check(x + width <= 251 && y + depth <= 251 && height <= 256, 'This STL set does not fit one X1C plate. Arrange it in Studio.');
      build.push(`<item objectid="${parent}" transform="1 0 0 0 1 0 0 0 1 ${x - min[0]} ${y - min[1]} ${-min[2]}"/>`);
      instances.push(`<model_instance>${metadata('object_id', parent)}${metadata('instance_id', i)}${metadata('identify_id', instances.length + 1)}</model_instance>`);
      x += width + 5;
      row = Math.max(row, depth);
    }
  }
  parts.set(modelPath, `${modelHeader(profile.jobName, false)}<resources>${objects.join('')}</resources><build>${build.join('')}</build></model>`);
  parts.set(configPath, `${xml}<config>${config.join('')}<plate>${metadata('plater_id', 1)}${metadata('plater_name', profile.jobName)}${instances.join('')}</plate></config>`);
  return filaments;
}

export async function studioExport(files: Source[], profile: Profile): Promise<Buffer> {
  const { nozzle, layerHeight, jobName } = profile;
  const presets = nozzle === .2 ? new Map([[.06, 'High Quality'], [.08, 'High Quality'], [.1, 'Standard']]) :
    new Map([[.08, 'Extra Fine'], [.12, 'Fine'], [.16, 'Optimal'], [.2, 'Standard'], [.24, 'Draft'], [.28, 'Extra Draft']]);
  check([.2, .4].includes(nozzle) && presets.has(layerHeight), 'Choose a compatible X1C nozzle and layer height.');
  check(jobName.length <= 128 && !/\p{Cc}/u.test(jobName) && files.length && files.length <= 16 &&
    files.every(f => Number.isSafeInteger(f.size) && f.size > 0 && Number.isInteger(f.count) && f.count > 0 && f.count <= 100 &&
      f.name.length <= 255 && !/\p{Cc}/u.test(f.name)) && files.reduce((sum, f) => sum + f.size, 0) <= 64 * mb,
  'Invalid or oversized Studio export. Choose up to 16 files totaling at most 64 MiB.');
  const project = files.length === 1 && /\.3mf$/i.test(files[0].name);
  check(project || files.every(f => /\.stl$/i.test(f.name)), 'Choose one Bambu Studio 3MF project or a set of STL files.');
  const parts = new Map([
    ['[Content_Types].xml', `${xml}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/>' +
      '<Default Extension="config" ContentType="application/octet-stream"/></Types>'],
    ['_rels/.rels', relationships([modelPath])],
  ]);
  try {
    for (const file of files) check((await file.handle.stat()).size === file.size, 'The model size changed. Review the project again.');
    const filaments = project ? await bambu(files[0], profile, parts) : await stls(files, profile, parts);
    const materials = filaments.map(f => f.material.toUpperCase());
    check(materials.every(type => filamentIds.has(type) && (nozzle === .4 || !['PA', 'TPU', 'PETG-CF'].includes(type))),
      'No compatible Studio preset for this material and nozzle.');
    const variant = nozzle === .2 ? ' 0.2 nozzle' : '';
    parts.set(projectPath, JSON.stringify({
      printer_model: 'Bambu Lab X1 Carbon', printer_variant: String(nozzle),
      printer_settings_id: `Bambu Lab X1 Carbon ${nozzle} nozzle`, nozzle_diameter: [String(nozzle)],
      print_settings_id: `${layerHeight.toFixed(2)}mm ${presets.get(layerHeight)} @BBL X1C${variant}`,
      layer_height: String(layerHeight), filament_colour: filaments.map(f => f.hex), filament_type: materials,
      filament_settings_id: materials.map(type => type === 'PETG-CF' ? 'Bambu PETG-CF @BBL X1C 0.4 nozzle'
        : `Generic ${type}${nozzle === .2 ? ' @0.2 nozzle' : ''}`),
      // Studio indexes these arrays by logical filament while loading a project.
      filament_ids: materials.map(type => filamentIds.get(type)), filament_diameter: materials.map(() => '1.75'),
      filament_is_support: materials.map(() => '0'), filament_soluble: materials.map(() => '0'),
      filament_vendor: materials.map(type => type === 'PETG-CF' ? 'Bambu Lab' : 'Generic'),
      default_filament_colour: materials.map(() => ''), single_extruder_multi_material: '1',
      extruder_colour: [filaments[0].hex], extruder_offset: ['0x0'], nozzle_type: 'hardened_steel',
      compatible_printers: [`Bambu Lab X1 Carbon ${nozzle} nozzle`],
      different_settings_to_system: Array(materials.length + 2).fill(''), inherits_group: Array(materials.length + 2).fill(''),
      printable_area: ['0x0', '256x0', '256x256', '0x256'], printable_height: '256',
      bed_exclude_area: ['0x0', '18x0', '18x28', '0x28'],
    }));
    return await archive(parts);
  } catch (error) {
    if (error instanceof IntakeError) throw error;
    throw new IntakeError(`Could not read the ${project ? '3MF project' : 'STL mesh'}. Check for damaged or unsupported data.`, 422);
  }
}
