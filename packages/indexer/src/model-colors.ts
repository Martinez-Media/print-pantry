import { SaxesParser } from 'saxes';
import { maxModelColors, previewColors, type MeshColors, type ModelColor } from '@print-pantry/contracts';
import type { Point3mf, Triangle3mf } from './preview.js';

type Part = { name?: string; filament?: number };
export type SlicerColors = { filaments: string[]; materials: string[]; parts: Map<string, Part>; incomplete: boolean; modifiers?: boolean };

export function colorHex(value: unknown) {
  return typeof value === 'string' && /^#[a-f\d]{6}([a-f\d]{2})?$/i.test(value) ? value.slice(0, 7).toUpperCase() : undefined;
}

export function slicerColors(settings?: string, model?: string): SlicerColors {
  const colors: SlicerColors = { filaments: [], materials: [], parts: new Map(), incomplete: false };
  if (settings) {
    try {
      const config = JSON.parse(settings);
      const list: unknown = config?.filament_colour;
      if (Array.isArray(list)) colors.filaments = list.slice(0, maxModelColors).map(value => colorHex(value) ?? '');
      if (Array.isArray(config?.filament_type)) colors.materials = config.filament_type.slice(0, maxModelColors)
        .map((value: unknown) => typeof value === 'string' && /^[a-zA-Z0-9+ ._-]{1,32}$/.test(value) ? value : '');
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      colors.incomplete = true;
    }
  }
  if (!model) return colors;
  const parser = new SaxesParser();
  let object = '', part = '', depth = 0;
  const invalid = new Error('Invalid 3MF color settings');
  parser.on('doctype', () => { throw invalid; });
  parser.on('error', () => { throw invalid; });
  parser.on('opentag', ({ name, attributes: a }) => {
    if (++depth > 32 || colors.parts.size > 25_000) throw invalid;
    if (name === 'object') object = a.id;
    if (name === 'part') {
      if (a.subtype && a.subtype !== 'normal_part') colors.modifiers = true;
      part = a.id;
    }
    if (name !== 'metadata' || !object || !a.value || !['name', 'extruder'].includes(a.key)) return;
    const key = `${object}:${part}`;
    const entry = colors.parts.get(key) ?? {};
    if (a.key === 'name') entry.name = a.value.trim().slice(0, 80);
    else if (/^[1-9]\d?$/.test(a.value) && Number(a.value) <= maxModelColors) entry.filament = Number(a.value);
    colors.parts.set(key, entry);
  });
  parser.on('closetag', ({ name }) => {
    if (name === 'part') part = '';
    if (name === 'object') object = '';
    depth--;
  });
  try { parser.write(model).close(); }
  catch (error) {
    if (error !== invalid) throw error;
    colors.parts.clear();
    colors.incomplete = true;
  }
  return colors;
}

const midpoint = (a: Point3mf, b: Point3mf): Point3mf =>
  [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2];

// Bambu paint_color is a reversed hex tree. Child order and the starting
// corner of each child matter when a painted boundary crosses a face.
export function paintFaces(face: Triangle3mf, code: string, remaining: number) {
  if (!code.length || code.length > 4096 || !/^[0-9a-f]+$/i.test(code)) return;
  const leaves: { face: Triangle3mf; filament: number }[] = [];
  let cursor = code.length;
  function visit(triangle: Triangle3mf, depth: number): boolean {
    if (!cursor || depth > 16 || leaves.length >= remaining) return false;
    const value = parseInt(code[--cursor], 16);
    const edges = value & 3, corner = value >> 2;
    if (!edges) {
      if (corner === 3 && !cursor) return false;
      const filament = corner === 3 ? 3 + parseInt(code[--cursor], 16) : corner;
      leaves.push({ face: triangle, filament });
      return true;
    }
    if (corner === 3 || (edges === 3 && corner)) return false;
    const a = triangle[corner], b = triangle[(corner + 1) % 3], c = triangle[(corner + 2) % 3];
    const bc = midpoint(b, c);
    const child = (x: Point3mf, y: Point3mf, z: Point3mf) => visit([x, y, z], depth + 1);
    if (edges === 1) return child(bc, c, a) && child(a, b, bc);
    const ab = midpoint(a, b), ca = midpoint(c, a);
    if (edges === 2) return child(b, c, ca) && child(ab, b, ca) && child(a, ab, ca);
    return child(ab, bc, ca) && child(bc, c, ca) && child(ab, b, bc) && child(a, ab, ca);
  }
  if (visit(face, 0) && !cursor) return leaves;
}

export function modelPalette(settings: SlicerColors) {
  const colors: MeshColors = { palette: [], slots: [] };
  const indices = new Map<string, number>();
  if (settings.incomplete) colors.approximate = true;
  function slot(key: string, label: string, hex?: string, filament?: number) {
    const found = indices.get(key);
    if (found !== undefined) return found;
    const index = indices.size;
    if (index >= maxModelColors) {
      colors.approximate = true;
      return 0;
    }
    indices.set(key, index);
    const material = filament && settings.materials[filament - 1];
    colors.palette.push({ label, hex: hex || previewColors[index % previewColors.length],
      ...(!hex && { suggested: true }), ...(filament && { filament }), ...(material && { material }) });
    return index;
  }
  function part(parent: string, id: string, index: number, painted: boolean, name?: string) {
    const info = settings.parts.get(`${parent}:${id}`) ?? settings.parts.get(`${parent}:`);
    const filament = info?.filament ?? settings.parts.get(`${parent}:`)?.filament ?? 1;
    const label = info?.name || name || `Part ${index + 1}`;
    return (paint: number, material?: ModelColor) => {
      if (painted) {
        const number = paint || filament;
        return slot(`paint:${number}`, `Filament ${number}`, settings.filaments[number - 1], number);
      }
      if (material) return slot(`material:${material.hex}`, material.label, material.hex);
      return slot(`part:${index}`, label, settings.filaments[filament - 1], filament);
    };
  }
  return { colors, part };
}
