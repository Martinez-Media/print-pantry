import type { ScadField, ScadValue, ScadValues } from '@print-pantry/contracts';
import { RequestError } from './print-core.js';

const maxFields = 64;
const maxString = 256;
const numberLiteral = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
const endMarker = /^end (?:of )?customizer$/i;

function validKey(key: string) {
  return /^[a-zA-Z_]\w{0,63}$/.test(key) && !(key in Object.prototype);
}

function validValue(value: unknown): value is ScadValue {
  if (typeof value === 'string') return value.length <= maxString &&
    !/[\p{Cc}\p{Cs}]/u.test(value.replace(/[\t\r\n]/g, ''));
  return typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value));
}

function validLabel(text: string) {
  return text.length <= 128 && validValue(text);
}

function literal(text: string): ScadValue | undefined {
  if (text === 'true' || text === 'false') return text === 'true';
  if (numberLiteral.test(text) && Number.isFinite(Number(text))) return Number(text);
  if (/^"(?:[^"\\\r\n]|\\(?:["\\nrt]|u[\da-fA-F]{4}))*"$/.test(text)) {
    try { return JSON.parse(text); } catch { return undefined; }
  }
}

function accepts(field: ScadField, value: unknown): value is ScadValue {
  if (!validValue(value) || typeof value !== typeof field.defaultValue) return false;
  if (field.options && !field.options.some((option) => option.value === value)) return false;
  if (typeof value === 'string') return value.length <= (field.maxLength ?? maxString);
  if (typeof value === 'number') {
    if ((field.min !== undefined && value < field.min) || (field.max !== undefined && value > field.max)) return false;
    if (field.step !== undefined) {
      const base = field.min ?? 0;
      const steps = (value - base) / field.step;
      const tolerance = Math.min(1e-7, 8 * Number.EPSILON * Math.max(1, Math.abs(steps), Math.abs(base / field.step)));
      return field.step > 0 && Number.isFinite(steps) && Math.abs(steps - Math.round(steps)) <= tolerance;
    }
  }
  return true;
}

function annotate(field: ScadField, note: string): boolean {
  const type = typeof field.defaultValue;
  const bracket = /^\[([^[\]]+)\]$/.exec(note)?.[1].trim();
  if (type === 'string') {
    field.maxLength = maxString;
    if (/^\d+$/.test(bracket ?? note)) {
      field.maxLength = Math.min(Number(bracket ?? note), maxString);
      return true;
    }
  }
  if (!bracket) return !note.startsWith('[');
  if (type === 'number' && !bracket.includes(',')) {
    const parts = bracket.split(':').map((part) => literal(part.trim()));
    if (parts.length > 3 || !parts.every((part): part is number => typeof part === 'number')) return false;
    field.min = parts.length === 1 ? 0 : parts[0];
    field.max = parts[parts.length - 1];
    if (parts.length === 3) field.step = parts[1];
    return true;
  }
  const choices = bracket.split(',');
  if (choices.length > 64) return false;
  field.options = [];
  for (const choice of choices) {
    const [raw, label = raw] = choice.split(':').map((part) => part.trim());
    const value = type === 'string' && !raw.startsWith('"') ? raw : literal(raw);
    if (!raw || !label || !validLabel(label) || choice.indexOf(':') !== choice.lastIndexOf(':') ||
        !validValue(value) || typeof value !== type || field.options.some((option) => option.value === value)) return false;
    field.options.push({ value, label });
  }
  return true;
}

export function parseScadFields(source: string): ScadField[] {
  const fields = new Map<string, ScadField>();
  const seen = new Set<string>();
  let group = 'Parameters';
  let description = '';
  let statement = '';
  let cursor = 0;
  // Consume strings and comments atomically: their braces, semicolons and markers are not code.
  const tokens = /\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\[\s\S]|[^"\\])*(?:"|\\?$)|\b(?:use|include)\s*<[^>]*>|\bmodule\b|[{}]|;[ \t]*(?:\/\/[^\r\n]*)?/g;
  for (const match of source.matchAll(tokens)) {
    const token = match[0];
    statement += source.slice(cursor, match.index);
    cursor = match.index! + token.length;
    if (token === 'module' || token === '{' || token === '}') break;
    if (token.startsWith('"')) {
      statement += token;
      continue;
    }
    if (!token.startsWith(';')) {
      if (!/\S/.test(statement)) {
        const heading = /^\/\*\s*\[([^[\]\r\n]+)\]\s*\*\/$/.exec(token)?.[1].trim();
        const comment = token.startsWith('//') ? token.slice(2).trim() : token.slice(2, -2).trim();
        if (endMarker.test(heading ?? comment)) break;
        if (heading) group = validLabel(heading) ? heading : 'Hidden';
        description = token.startsWith('//') && validLabel(comment) && !comment.includes(';') ? comment : '';
        statement = '';
      }
      statement += ' ';
      continue;
    }
    const assignment = /^([a-zA-Z_]\w*)\s*=\s*([\s\S]*)$/.exec(statement.trim());
    const label = description;
    statement = description = '';
    if (!assignment) continue;
    const [, key, text] = assignment;
    if (!validKey(key)) continue;
    if (seen.has(key)) {
      fields.delete(key);
      continue;
    }
    seen.add(key);
    if (group.toLowerCase() === 'hidden' || fields.size >= maxFields) continue;
    const defaultValue = literal(text);
    if (!validValue(defaultValue)) continue;
    const field: ScadField = { key, label: label || key.replaceAll('_', ' '), group, defaultValue };
    const note = token.replace(/^;\s*(?:\/\/)?/, '').trim();
    if (annotate(field, note) && accepts(field, defaultValue)) fields.set(key, field);
  }
  return [...fields.values()];
}

export function validateScadValues(fields: ScadField[], values: ScadValues): ScadValues {
  const keys = new Set(fields.map((field) => field.key));
  if (!values || typeof values !== 'object' || Array.isArray(values) || fields.length > maxFields ||
      keys.size !== fields.length || Object.keys(values).some((key) => !keys.has(key))) {
    throw new RequestError(400, 'Invalid or unknown OpenSCAD parameters.');
  }
  const result: ScadValues = {};
  for (const field of fields) {
    const value = Object.hasOwn(values, field.key) ? values[field.key] : field.defaultValue;
    if (!validKey(field.key) || !accepts(field, value)) throw new RequestError(400, `Invalid OpenSCAD parameter: ${field.key}.`);
    result[field.key] = value;
  }
  return result;
}

export function scadDefines(values: ScadValues): string[] {
  const entries = Object.entries(values);
  if (entries.length > maxFields) throw new RequestError(400, 'Too many OpenSCAD parameters.');
  return entries.flatMap(([key, value]) => {
    if (!validKey(key) || !validValue(value)) throw new RequestError(400, 'Invalid OpenSCAD parameter.');
    return ['-D', `${key}=${JSON.stringify(value)}`];
  });
}
