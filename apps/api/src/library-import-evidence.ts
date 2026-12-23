import { basename, extname } from 'node:path';
import type { FileHandle } from 'node:fs/promises';
import { isArchiveOrBackup, type LegacyImportEvidence, type LegacyImportProject } from '@print-pantry/contracts';
import { inspectThreeMfKind, Invalid3mfError } from '@print-pantry/indexer';
import { openLibraryFile } from './files.js';
import { isSourceSidecar, sidecarUrls, SourceSidecarError, sourceSidecarLimit } from './source-sidecars.js';
import { importSource, InvalidSourceUrlError } from './import-sources.js';
import { binaryStlCount } from './mesh-preview.js';

const inspectedFormats = new Set(['.stl', '.3mf', '.step', '.stp', '.fcstd', '.gcode', '.png', '.jpg', '.jpeg']);

// Positive contradictions only: these checks cannot certify that a model is printable.
async function formatMismatch(handle: FileHandle, size: number, extension: string) {
  if (!size) return 'empty file';
  const header = Buffer.alloc(Math.min(size, 512));
  const { bytesRead } = await handle.read(header, 0, header.length, 0);
  if (bytesRead !== header.length) throw new Error('File changed during format inspection');
  const step = extension === '.step' || extension === '.stp';
  // STL permits arbitrary header text, including strings resembling other formats.
  const triangles = binaryStlCount(header, size);
  if (triangles !== undefined && (step || extension === '.stl')) {
    if (step) return 'binary STL data';
    return triangles === 0 ? 'empty binary STL' : undefined;
  }
  if (header.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) {
    return extension === '.png' ? undefined : 'PNG image';
  }
  if (header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) {
    return extension === '.jpg' || extension === '.jpeg' ? undefined : 'JPEG image';
  }
  const text = header.toString('utf8').trimStart();
  if (/^(?:<!doctype\s+html\b|<html\b)/i.test(text)) return 'HTML document';
  if (!step && /^ISO-10303-21;\s*HEADER;/i.test(text)) return 'STEP data';
  if (header.subarray(4, 32).toString('utf16le') === 'SketchUp Model') return 'SketchUp model';
  if (size <= 1024 && /^(?:controlled placeholder\b|(?:3mf|freecad) acceptance placeholder\b|;[^\r\n]{0,100}\bacceptance fixture\b)/i.test(text)) {
    return 'placeholder rather than a production file';
  }
}

function thingiverseCredit(text: string) {
  // Older exports start with a punctuation-only logo, then the URL and license byline.
  const [first, second] = text.replace(/^[\s.,:`]+/, '').split(/\r?\n/, 2);
  if (first.length > 2048 || first.includes('\uFFFD')) return;
  const credit = first.trim().match(/^.+ by ([\w.-]{1,256}) on Thingiverse: (https?:\/\/\S+)$/i);
  if (credit) return { author: credit[1], url: credit[2] };
  if (!second || second.length > 2048 || !/^https?:\/\/\S+$/i.test(first.trim())) return;
  const license = second.trim().match(/^.+ by ([\w.-]{1,256}) is licensed under the Creative Commons .+ license\.$/i);
  if (license) return { author: license[1], url: first.trim() };
}

export async function inspectLegacyEvidence(root: string, project: LegacyImportProject): Promise<LegacyImportEvidence> {
  const printGuidance: NonNullable<LegacyImportEvidence['printGuidance']> = [];
  const evidence: LegacyImportEvidence = { source: [], author: [], threeMf: [], printGuidance, formatIssues: [] };
  for (const file of project.files) {
    const path = file.originalPath;
    if (isArchiveOrBackup(path)) continue;
    const name = basename(path).toLowerCase();
    const readme = /^readme(?:\.(?:md|txt|rst))?$/.test(name);
    const sidecar = isSourceSidecar(path);
    const extension = extname(name);
    const inspectFormat = inspectedFormats.has(extension);
    if (!sidecar && !readme && !inspectFormat) continue;
    const opened = await openLibraryFile(root, project.sourcePath ? `${project.sourcePath}/${path}` : path);
    try {
      if (inspectFormat) {
        const reason = await formatMismatch(opened.handle, opened.stats.size, extension);
        if (reason) (evidence.formatIssues ??= []).push({ path, reason });
        if (reason || extension !== '.3mf') continue;
        try {
          evidence.threeMf.push({ path, ...await inspectThreeMfKind(opened.handle) });
        } catch (error) {
          if (!(error instanceof Invalid3mfError)) throw error;
          evidence.threeMf.push({ path, kind: 'unknown', evidence: 'Could not verify the 3MF package structure.' });
        }
      } else if (opened.stats.size <= sourceSidecarLimit) {
        const bytes = Buffer.alloc(sourceSidecarLimit);
        const { bytesRead } = await opened.handle.read(bytes, 0, bytes.length, 0);
        const text = bytes.toString('utf8', 0, bytesRead);
        const addUrl = (candidate: unknown, thingiverseAuthor?: string) => {
          if (typeof candidate !== 'string') return;
          try {
            const { url, canonicalUrl, provider, modelId } = importSource(candidate);
            if (thingiverseAuthor) {
              if (provider !== 'thingiverse' || !modelId) return;
              addAuthor(thingiverseAuthor);
            }
            if (!evidence.source.some((entry) => entry.path === path && entry.url === url)) evidence.source.push({ path, url, canonicalUrl });
          } catch (error) { if (!(error instanceof InvalidSourceUrlError)) throw error; }
        };
        const addAuthor = (candidate: unknown) => {
          if (typeof candidate === 'string' && candidate.trim() && candidate.length <= 256 &&
            !evidence.author.some((entry) => entry.path === path && entry.name === candidate.trim())) {
            evidence.author.push({ path, name: candidate.trim() });
          }
        };
        if (sidecar) {
          try { for (const url of sidecarUrls(path, bytes.subarray(0, bytesRead))) addUrl(url); }
          catch (error) { if (!(error instanceof SourceSidecarError)) throw error; }
        }
        if (name.endsWith('.json')) {
          let parsed: unknown;
          try { parsed = JSON.parse(text); } catch { continue; }
          if (parsed && typeof parsed === 'object') {
            if ('designer' in parsed) addAuthor(parsed.designer);
            if ('author' in parsed) addAuthor(parsed.author);
          }
        } else if (readme) {
          const credit = thingiverseCredit(text);
          if (credit) addUrl(credit.url, credit.author);
          for (const [, candidate] of text.matchAll(/^(?:source(?: url)?|url)\s*[:=]\s*(https?:\/\/\S+)\s*$/gim)) addUrl(candidate);
          for (const [, candidate] of text.matchAll(/^(?:designer|author|creator)\s*:\s*(.+)$/gim)) addAuthor(candidate);
          for (const line of text.split(/\r?\n/)) {
            if (printGuidance.length === 20) break;
            const guidance = line.trim().replace(/^[-*]\s+/, '');
            if (guidance.length <= 280 && !/\p{Cc}/u.test(guidance) &&
              (/^(?:print instructions?|print guidance|recommended (?:print )?files)\s*:\s*\S/i.test(guidance) ||
                /^print\s+(?:only\s+)?(?:\d+\s+copies?\s+of\s+)?.+\.(?:stl|3mf|obj)(?=[`'";,.\s]|$)/i.test(guidance))) {
              printGuidance.push({ path, text: guidance });
            }
          }
        }
      }
    } finally { await opened.handle.close(); }
  }
  return evidence;
}
