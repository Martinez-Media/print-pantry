import { constants } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import type { Readable } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import { SaxesParser } from 'saxes';
import sharp from 'sharp';
import yauzl, { type Entry, type ZipFile } from 'yauzl';
import type { MeshColors, ModelColor } from '@print-pantry/contracts';
import { colorHex, modelPalette, paintFaces, slicerColors, type SlicerColors } from './model-colors.js';

const MAX_ENTRIES = 4096;
const MAX_THUMBNAIL_BYTES = 4 * 1024 * 1024;
const MAX_THUMBNAIL_PIXELS = 16_000_000;
const MAX_MODEL_BYTES = 32 * 1024 * 1024;
const MAX_XML_SECTION = 256 * 1024;
const MAX_XML_DEPTH = 64;
const MAX_MODEL_RECORDS = 750_000;
const MAX_MODEL_REFERENCES = 25_000;
const MAX_BUILD_VISITS = 100_000;
const MAX_BUILD_TRIANGLES = 1_000_000;
const MAX_RENDER_TRIANGLES = 350_000;
const MAX_INTERACTIVE_TRIANGLES = 250_000;
const SAMPLE_TRIANGLES = 75_000;
export type Point3mf = [number, number, number];
export type Triangle3mf = [Point3mf, Point3mf, Point3mf];

export class Invalid3mfError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'Invalid3mfError';
  }
}

function archiveError(error: unknown): Error {
  if (error instanceof Invalid3mfError) return error;
  if (error instanceof Error && /^E[A-Z]+$/.test((error as NodeJS.ErrnoException).code ?? '')) return error;
  return new Invalid3mfError('Invalid 3MF archive', { cause: error });
}

function openZip(handle: FileHandle): Promise<ZipFile> {
  return new Promise((resolve, reject) => {
    yauzl.fromFd(handle.fd, { lazyEntries: true, autoClose: false, strictFileNames: true,
      validateEntrySizes: true }, (error, archive) => {
      if (error || !archive) reject(archiveError(error ?? new Invalid3mfError('Unable to open 3MF archive')));
      else resolve(archive);
    });
  });
}

function listEntries(zip: ZipFile): Promise<Entry[]> {
  return new Promise((resolve, reject) => {
    const entries: Entry[] = [];
    let filenameBytes = 0;
    zip.on('entry', (entry: Entry) => {
      filenameBytes += Buffer.byteLength(entry.fileName);
      if (entries.length >= MAX_ENTRIES || filenameBytes > 1024 * 1024) {
        reject(new Invalid3mfError('3MF archive exceeds metadata limits'));
        return;
      }
      entries.push(entry);
      zip.readEntry();
    });
    zip.once('end', () => resolve(entries));
    zip.once('error', (error) => reject(archiveError(error)));
    zip.readEntry();
  });
}

function readEntry(zip: ZipFile, entry: Entry): Promise<Buffer> {
  if (entry.uncompressedSize > MAX_THUMBNAIL_BYTES) throw new Invalid3mfError('3MF thumbnail exceeds size limit');
  return new Promise((resolve, reject) => {
    zip.openReadStream(entry, (error, stream) => {
      if (error || !stream) {
        reject(archiveError(error ?? new Invalid3mfError('Unable to read 3MF thumbnail')));
        return;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      stream.on('data', (chunk: Buffer) => {
        total += chunk.length;
        if (total > MAX_THUMBNAIL_BYTES) stream.destroy(new Invalid3mfError('3MF thumbnail exceeds size limit'));
        else chunks.push(chunk);
      });
      stream.once('end', () => resolve(Buffer.concat(chunks)));
      stream.once('error', (error) => reject(archiveError(error)));
    });
  });
}

function openModelStream(zip: ZipFile, entry: Entry): Promise<Readable> {
  return new Promise((resolve, reject) => {
    zip.openReadStream(entry, (error, stream) => {
      if (error || !stream) reject(archiveError(error ?? new Invalid3mfError('Unable to read 3MF model')));
      else resolve(stream);
    });
  });
}

function readPrefix(zip: ZipFile, entry: Entry, limit = 64 * 1024): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    zip.openReadStream(entry, (error, stream) => {
      if (error || !stream) {
        reject(archiveError(error ?? new Invalid3mfError('Unable to read 3MF model')));
        return;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      stream.on('data', (chunk: Buffer) => {
        const remaining = limit - total;
        chunks.push(chunk.subarray(0, remaining));
        total += Math.min(chunk.length, remaining);
        if (total >= limit) {
          resolve(Buffer.concat(chunks));
          stream.destroy();
        }
      });
      stream.once('end', () => resolve(Buffer.concat(chunks)));
      stream.once('error', (error) => reject(archiveError(error)));
    });
  });
}

function imageType(bytes: Buffer): 'image/png' | 'image/jpeg' | null {
  if (bytes.length >= 24
    && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    && bytes.readUInt32BE(8) === 13 && bytes.toString('ascii', 12, 16) === 'IHDR'
    && bytes.readUInt32BE(16) > 0 && bytes.readUInt32BE(20) > 0
    && bytes.readUInt32BE(16) * bytes.readUInt32BE(20) <= 32_000_000) return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  return null;
}

export async function validateImage(file: string): Promise<void> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const bytes = Buffer.alloc(1024);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    const ext = file.slice(file.lastIndexOf('.')).toLowerCase();
    const valid = imageType(bytes.subarray(0, bytesRead)) !== null
      || (ext === '.gif' && bytes.subarray(0, 4).toString() === 'GIF8')
      || (ext === '.webp' && bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP')
      || (ext === '.svg' && /^\s*(?:<\?xml[^>]*>\s*)?<svg(?:\s|>)/i.test(bytes.subarray(0, bytesRead).toString()));
    if (!valid) throw new Error('Image header does not match a supported image format');
  } finally {
    await handle.close();
  }
}

async function inspectZip(zip: ZipFile): Promise<{ entryName: string; bytes: Buffer; mimeType: 'image/png' | 'image/jpeg' } | null> {
  const entries = await listEntries(zip);
  const types = entries.find((entry) => entry.fileName === '[Content_Types].xml');
  const model = entries.find((entry) => /^3D\/.+\.model$/i.test(entry.fileName));
  if (!types || !model) throw new Invalid3mfError('3MF archive is missing its content types or model');
  if (!/<Types(?:\s|\/|>)/.test((await readPrefix(zip, types)).toString())
    || !/<model(?:\s|\/|>)/.test((await readPrefix(zip, model)).toString())) {
    throw new Invalid3mfError('3MF archive has invalid content types or model XML');
  }
  const [thumbnail] = entries.flatMap((entry) => {
    const rank = thumbnailRank(entry.fileName);
    return rank ? [{ entry, rank }] : [];
  }).sort((a, b) => a.rank[0] - b.rank[0] || a.rank[1] - b.rank[1] || a.rank[2] - b.rank[2]
    || (a.entry.fileName < b.entry.fileName ? -1 : a.entry.fileName > b.entry.fileName ? 1 : 0));
  return thumbnail ? readThumbnail(zip, thumbnail.entry) : null;
}

function thumbnailRank(name: string): [plate: number, reduced: number, format: number] | null {
  const primary = /^(?:(?:Metadata|Thumbnails|docProps)\/)?thumbnail\.(png|jpe?g)$/i.exec(name);
  if (primary) return [0, 0, /^png$/i.test(primary[1]) ? 0 : 1];
  const plate = /^Metadata\/plate_(?:(\d+)(_small)?|no_light_(\d+))\.(png|jpe?g)$/i.exec(name);
  const number = plate ? Number(plate[1] ?? plate[3]) : NaN;
  return plate && number > 0 && Number.isSafeInteger(number)
    ? [number, plate[2] ? 2 : plate[3] ? 1 : 0, /^png$/i.test(plate[4]) ? 0 : 1]
    : null;
}

async function readThumbnail(zip: ZipFile, entry: Entry) {
  const bytes = await readEntry(zip, entry);
  const mimeType = imageType(bytes);
  const invalid = (cause?: unknown) => new Invalid3mfError(`Invalid 3MF thumbnail: ${entry.fileName}`, { cause });
  if (!mimeType || (mimeType === 'image/png') !== /\.png$/i.test(entry.fileName)) throw invalid();
  try {
    await sharp(bytes, { limitInputPixels: MAX_THUMBNAIL_PIXELS, failOn: 'warning' })
      .resize(1, 1, { fastShrinkOnLoad: false }).png().toBuffer();
  } catch (error) {
    throw invalid(error);
  }
  return { entryName: entry.fileName, bytes, mimeType };
}

export async function inspectThreeMf(file: string): Promise<string | null> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    return (await inspectZip(await openZip(handle)))?.entryName ?? null;
  } finally {
    await handle.close();
  }
}

export async function inspectThreeMfKind(handle: FileHandle): Promise<{
  kind: 'model' | 'slicer-project'; evidence: string;
}> {
  const zip = await openZip(handle);
  const entries = await listEntries(zip);
  const types = entries.find((entry) => entry.fileName === '[Content_Types].xml');
  const model = entries.find((entry) => /^3D\/.+\.model$/i.test(entry.fileName));
  if (!types || !model || !/<Types(?:\s|\/|>)/.test((await readPrefix(zip, types)).toString())
    || !/<model(?:\s|\/|>)/.test((await readPrefix(zip, model)).toString())) {
    throw new Invalid3mfError('3MF archive is missing content types or model XML');
  }
  const profile = entries.find((entry) => /^Metadata\/(?:Slic3r_PE(?:_model)?\.config|project_settings\.config|model_settings\.config|slice_info\.config|plate_\d+\.gcode)$/i.test(entry.fileName));
  return profile
    ? { kind: 'slicer-project', evidence: profile.fileName }
    : { kind: 'model', evidence: 'Model XML found; no recognized slicer settings or toolpath entries.' };
}

export async function readThreeMfThumbnail(file: string, entryName: string): Promise<{ bytes: Buffer; contentType: string }> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const zip = await openZip(handle);
    const entries = await listEntries(zip);
    const entry = entries.find((candidate) => candidate.fileName === entryName && thumbnailRank(candidate.fileName));
    if (!entry) throw new Invalid3mfError('3MF thumbnail not found');
    const { bytes, mimeType } = await readThumbnail(zip, entry);
    return { bytes, contentType: mimeType };
  } finally {
    await handle.close();
  }
}

export async function read3mfThumbnailFromHandle(
  handle: FileHandle,
): Promise<{ mimeType: 'image/png' | 'image/jpeg'; bytes: Buffer } | null> {
  const preview = await inspectZip(await openZip(handle));
  return preview ? { bytes: preview.bytes, mimeType: preview.mimeType } : null;
}

export async function read3mfThumbnail(file: string): Promise<{ mimeType: 'image/png' | 'image/jpeg'; bytes: Buffer } | null> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    return await read3mfThumbnailFromHandle(handle);
  } finally {
    await handle.close();
  }
}

type Transform3mf = [number, number, number, number, number, number, number, number, number, number, number, number];
const identityTransform: Transform3mf = [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0];

function finiteNumber(value: string | undefined, label: string): number {
  const number = Number(value);
  if (!value?.trim() || !Number.isFinite(number) || Math.abs(number) > 1e9) throw new Invalid3mfError(`Invalid 3MF ${label}`);
  return number;
}

function transform(value: string | undefined): Transform3mf {
  if (value == null || value === '') return identityTransform;
  const values = value.trim().split(/\s+/, 13).map((item) => finiteNumber(item, 'transform'));
  if (values.length !== 12) throw new Invalid3mfError('Invalid 3MF transform');
  return values as Transform3mf;
}

function transformPoint([x, y, z]: Point3mf, matrix: Transform3mf): Point3mf {
  return [
    x * matrix[0] + y * matrix[3] + z * matrix[6] + matrix[9],
    x * matrix[1] + y * matrix[4] + z * matrix[7] + matrix[10],
    x * matrix[2] + y * matrix[5] + z * matrix[8] + matrix[11],
  ];
}

const RECORD_BLOCK = 4096;

class Triples {
  private readonly blocks: (Float64Array | Uint32Array)[] = [];
  length = 0;

  constructor(private readonly Block: typeof Float64Array | typeof Uint32Array) {}

  push([a, b, c]: Point3mf) {
    const blockIndex = Math.floor(this.length / RECORD_BLOCK);
    const start = (this.length++ % RECORD_BLOCK) * 3;
    const block = this.blocks[blockIndex] ??= new this.Block(RECORD_BLOCK * 3);
    block[start] = a;
    block[start + 1] = b;
    block[start + 2] = c;
  }

  at(index: number): Point3mf {
    const block = this.blocks[Math.floor(index / RECORD_BLOCK)];
    const start = (index % RECORD_BLOCK) * 3;
    return [block[start], block[start + 1], block[start + 2]];
  }
}

type Mesh = { vertexStart: number; vertexCount: number; faceStart: number; faceCount: number;
  paint?: Map<number, string>; materials?: Map<number, string> };
type Reference = { part: string; id: string; matrix: Transform3mf };
type ModelObject = { mesh?: Mesh; components: Reference[]; name?: string; pid?: string; pindex?: string };
type ModelPart = { objects: Map<string, ModelObject>; build: Reference[]; materials: Map<string, ModelColor> };

async function parseModel(
  zip: ZipFile, entry: Entry, vertices: Triples, faces: Triples, budget: { bytes: number; references: number }, colored: boolean,
): Promise<ModelPart> {
  const part: ModelPart = { objects: new Map(), build: [], materials: new Map() };
  let group = '', materialIndex = 0;
  const parser = new SaxesParser();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const stack: string[] = [];
  let object: ModelObject | undefined;
  let mesh: Mesh | undefined;
  let sectionEnd = 0;
  const section = () => {
    if (parser.position - sectionEnd > MAX_XML_SECTION) throw new Invalid3mfError('3MF XML section exceeds size limit');
    sectionEnd = parser.position;
  };
  parser.on('error', (cause) => { throw new Invalid3mfError('3MF model XML is invalid', { cause }); });
  parser.on('doctype', () => { throw new Invalid3mfError('3MF model XML cannot contain a doctype'); });
  parser.on('text', section);
  parser.on('comment', section);
  parser.on('cdata', section);
  parser.on('processinginstruction', section);
  parser.on('opentag', ({ name, attributes }) => {
    section();
    stack.push(name.slice(name.lastIndexOf(':') + 1));
    if (stack.length > MAX_XML_DEPTH) throw new Invalid3mfError('3MF XML exceeds nesting limit');
    if (stack.length === 1 && stack[0] !== 'model') throw new Invalid3mfError('3MF model root is missing');
    if (stack.length > 6) return;
    switch (stack.join('/')) {
      case 'model/resources/basematerials':
      case 'model/resources/colorgroup':
        group = colored && attributes.id?.length <= 32 ? attributes.id : '';
        materialIndex = 0;
        break;
      case 'model/resources/basematerials/base':
      case 'model/resources/colorgroup/color': {
        const hex = colorHex(attributes.displaycolor ?? attributes.color);
        const index = materialIndex++;
        if (group && hex && part.materials.size < 4096) {
          part.materials.set(`${group}:${index}`, { label: attributes.name?.trim().slice(0, 80) || `Color ${index + 1}`, hex });
        }
        break;
      }
      case 'model/resources/object': {
        if (++budget.references > MAX_MODEL_REFERENCES) throw new Invalid3mfError('3MF model has too many references');
        const id = attributes.id;
        if (!id || part.objects.has(id)) throw new Invalid3mfError('Invalid or duplicate 3MF object ID');
        object = { components: [], name: attributes.name?.trim().slice(0, 80), pid: attributes.pid, pindex: attributes.pindex };
        part.objects.set(id, object);
        break;
      }
      case 'model/resources/object/mesh':
        if (object!.mesh) throw new Invalid3mfError('3MF object has multiple meshes');
        mesh = { vertexStart: vertices.length, vertexCount: 0, faceStart: faces.length, faceCount: 0 };
        object!.mesh = mesh;
        break;
      case 'model/resources/object/mesh/vertices/vertex':
        if (vertices.length + faces.length >= MAX_MODEL_RECORDS) throw new Invalid3mfError('3MF mesh exceeds record limit');
        vertices.push([finiteNumber(attributes.x, 'vertex'), finiteNumber(attributes.y, 'vertex'), finiteNumber(attributes.z, 'vertex')]);
        mesh!.vertexCount++;
        break;
      case 'model/resources/object/mesh/triangles/triangle': {
        if (vertices.length + faces.length >= MAX_MODEL_RECORDS) throw new Invalid3mfError('3MF mesh exceeds record limit');
        const indices: Point3mf = [finiteNumber(attributes.v1, 'triangle index'),
          finiteNumber(attributes.v2, 'triangle index'), finiteNumber(attributes.v3, 'triangle index')];
        if (indices.some((index) => !Number.isInteger(index) || index < 0 || index >= mesh!.vertexCount)) {
          throw new Invalid3mfError('3MF triangle references an invalid vertex');
        }
        const paint = attributes.paint_color ?? attributes['slic3rpe:mmu_segmentation'];
        if (colored && paint) (mesh!.paint ??= new Map()).set(faces.length, paint);
        if (colored && (attributes.p1 || attributes.pid)) {
          const pid = attributes.pid ?? object!.pid;
          const index = attributes.p1 ?? object!.pindex ?? '0';
          if (pid && pid.length <= 32 && index.length <= 32) (mesh!.materials ??= new Map()).set(faces.length, `${pid}:${index}`);
        }
        faces.push(indices);
        mesh!.faceCount++;
        break;
      }
      case 'model/build/item':
      case 'model/resources/object/components/component': {
        if (colored && ['0', 'false'].includes(attributes.printable)) {
          throw new Invalid3mfError('Review nonprinting components in the slicer.');
        }
        if (++budget.references > MAX_MODEL_REFERENCES) throw new Invalid3mfError('3MF model has too many references');
        if (!attributes.objectid) throw new Invalid3mfError('3MF reference has no object ID');
        const path = attributes.path ?? Object.entries(attributes).find(([key]) => key.endsWith(':path'))?.[1];
        (stack.length === 3 ? part.build : object!.components).push({
          part: path?.replace(/^\//, '') ?? entry.fileName, id: attributes.objectid, matrix: transform(attributes.transform),
        });
        break;
      }
    }
  });
  parser.on('closetag', () => {
    section();
    if (stack.length === 4 && stack[3] === 'mesh') mesh = undefined;
    if (stack.length === 3 && stack[2] === 'object') object = undefined;
    stack.pop();
  });

  const readXml = (chunk?: Buffer) => {
    let text: string;
    try { text = decoder.decode(chunk, { stream: !!chunk }); }
    catch (cause) { throw new Invalid3mfError('3MF model XML is not valid UTF-8', { cause }); }
    parser.write(text);
    if (parser.position - sectionEnd > MAX_XML_SECTION) throw new Invalid3mfError('3MF XML section exceeds size limit');
  };
  const stream = await openModelStream(zip, entry);
  try {
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      budget.bytes += chunk.length;
      if (budget.bytes > MAX_MODEL_BYTES) throw new Invalid3mfError('3MF model exceeds size limit');
      for (let offset = 0; offset < chunk.length; offset += 16 * 1024) {
        readXml(chunk.subarray(offset, offset + 16 * 1024));
        await setImmediate();
      }
    }
    readXml();
    parser.close();
  } catch (error) {
    throw archiveError(error);
  } finally {
    stream.destroy();
  }
  return part;
}

function compose(inner: Transform3mf, outer: Transform3mf): Transform3mf {
  if (inner === identityTransform) return outer;
  if (outer === identityTransform) return inner;
  const linear: Transform3mf = [...outer];
  for (let row = 0; row < 9; row += 3) {
    for (let axis = 0; axis < 3; axis++) {
      linear[row + axis] = inner[row] * outer[axis] + inner[row + 1] * outer[3 + axis] + inner[row + 2] * outer[6 + axis];
    }
  }
  [linear[9], linear[10], linear[11]] = transformPoint([inner[9], inner[10], inner[11]], outer);
  if (!linear.every(Number.isFinite)) throw new Invalid3mfError('Invalid composed 3MF transform');
  return linear;
}

type GeometryMode = 'interactive' | 'render';

async function expandBuild(
  parts: Map<string, ModelPart>, root: ModelPart, vertices: Triples, faces: Triples,
  mode: GeometryMode, settings?: SlicerColors,
): Promise<{ triangles: Triangle3mf[]; sampled: boolean; colors?: MeshColors }> {
  const palette = settings && modelPalette(settings);
  const placements: { mesh: Mesh; matrix: Transform3mf; object: ModelObject; reference: Reference; parentId: string }[] = [];
  const maxTriangles = mode === 'render' ? MAX_RENDER_TRIANGLES : MAX_BUILD_TRIANGLES;
  let count = 0;
  let visits = 0;
  const ancestry = new Set<ModelObject>();
  const visit = async (reference: Reference, parent: Transform3mf, parentId: string) => {
    if (++visits > MAX_BUILD_VISITS) throw new Invalid3mfError('3MF component expansion exceeds limit');
    if (visits % 2048 === 0) await setImmediate();
    const object = parts.get(reference.part)?.objects.get(reference.id);
    if (!object) throw new Invalid3mfError('3MF component references an unknown object');
    if (ancestry.has(object) || ancestry.size > 32) throw new Invalid3mfError('3MF component cycle or depth exceeds limit');
    const matrix = compose(reference.matrix, parent);
    if (object.mesh) {
      count += object.mesh.faceCount;
      if (count > maxTriangles) throw new Invalid3mfError('3MF build has too many triangles');
      if (object.mesh.faceCount > 0) placements.push({ mesh: object.mesh, matrix, object, reference, parentId });
    } else {
      ancestry.add(object);
      for (const component of object.components) await visit(component, matrix, parentId);
      ancestry.delete(object);
    }
  };
  for (const item of root.build) await visit(item, identityTransform, item.id);
  if (!count) throw new Invalid3mfError('3MF model has no mesh triangles');

  const triangles: Triangle3mf[] = [];
  const limit = mode === 'interactive' && count > MAX_INTERACTIVE_TRIANGLES ? SAMPLE_TRIANGLES : count;
  let start = 0, emitted = 0;
  let extra = MAX_RENDER_TRIANGLES - limit;
  let paintBudget = 4 * 1024 * 1024;
  for (const [index, { mesh, matrix, object, reference, parentId }] of placements.entries()) {
    const end = start + mesh.faceCount;
    const slot = palette?.part(parentId, reference.id, index, !!mesh.paint, object.name);
    const materials = parts.get(reference.part)!.materials;
    const material = object.pid && materials.get(`${object.pid}:${object.pindex ?? 0}`);
    for (; emitted < limit && Math.floor(emitted * count / limit) < end; emitted++) {
      const face = mesh.faceStart + Math.floor(emitted * count / limit) - start;
      const triangle = faces.at(face).map((index) =>
        transformPoint(vertices.at(mesh.vertexStart + index), matrix)) as Triangle3mf;
      if (!triangle.every((point) => point.every((coordinate) => Number.isFinite(coordinate) && Math.abs(coordinate) <= 1e9))) {
        throw new Invalid3mfError('Invalid transformed 3MF vertex');
      }
      const code = mesh.paint?.get(face);
      if (palette && slot) {
        const painted = code && (paintBudget -= code.length) >= 0 && paintFaces(triangle, code, extra + 1);
        if (painted) {
          extra -= painted.length - 1;
          for (const leaf of painted) {
            triangles.push(leaf.face);
            palette.colors.slots.push(slot(leaf.filament));
          }
        } else {
          if (code) palette.colors.approximate = true;
          const key = mesh.materials?.get(face);
          palette.colors.slots.push(slot(0, key ? materials.get(key) : material || undefined));
          triangles.push(triangle);
        }
      } else triangles.push(triangle);
      if (emitted % 2048 === 2047) await setImmediate();
    }
    start = end;
  }
  return { triangles, sampled: count > limit, ...(palette && { colors: palette.colors }) };
}

async function readGeometry(
  handle: FileHandle, mode: GeometryMode, colored = false,
): Promise<{ triangles: Triangle3mf[]; sampled: boolean; colors?: MeshColors }> {
  const zip = await openZip(handle);
  const entries = await listEntries(zip);
  const models = entries.filter((entry) => /^3D\/.+\.model$/i.test(entry.fileName));
  if (!models.length) throw new Invalid3mfError('3MF model part is missing');
  if (models.reduce((size, entry) => size + entry.uncompressedSize, 0) > MAX_MODEL_BYTES) {
    throw new Invalid3mfError('3MF model exceeds size limit');
  }
  const parts = new Map<string, ModelPart>();
  const vertices = new Triples(Float64Array);
  const faces = new Triples(Uint32Array);
  const budget = { bytes: 0, references: 0 };
  for (const model of models) {
    if (parts.has(model.fileName)) throw new Invalid3mfError('3MF archive contains duplicate model parts');
    parts.set(model.fileName, await parseModel(zip, model, vertices, faces, budget, colored));
  }
  const root = models.find((model) => /^3D\/3dmodel\.model$/i.test(model.fileName)) ?? models[0];
  let skippedSettings = false;
  const config = async (name: string) => {
    const entry = entries.find(item => item.fileName.toLowerCase() === `metadata/${name}_settings.config`);
    if (!entry) return;
    if (entry.uncompressedSize > 1024 * 1024) {
      skippedSettings = true;
      return;
    }
    return (await readEntry(zip, entry)).toString('utf8');
  };
  const settings = colored ? slicerColors(await config('project'), await config('model')) : undefined;
  if (settings?.modifiers) throw new Invalid3mfError('Review modifier volumes in the slicer.');
  if (settings && skippedSettings) settings.incomplete = true;
  return expandBuild(parts, parts.get(root.fileName)!, vertices, faces, mode, settings);
}

export function read3mfGeometryFromHandle(handle: FileHandle, colored = false) {
  return readGeometry(handle, 'interactive', colored);
}

export function read3mfRenderGeometryFromHandle(handle: FileHandle) {
  return readGeometry(handle, 'render');
}
