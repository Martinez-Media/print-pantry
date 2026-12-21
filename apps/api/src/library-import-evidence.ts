import { basename } from 'node:path';
import { isArchiveOrBackup, type LegacyImportEvidence, type LegacyImportProject } from '@print-pantry/contracts';
import { inspectThreeMfKind, Invalid3mfError } from '@print-pantry/indexer';
import { openLibraryFile } from './files.js';
import { isSourceSidecar, sidecarUrls, SourceSidecarError, sourceSidecarLimit } from './source-sidecars.js';
import { importSource, InvalidSourceUrlError } from './import-sources.js';

export async function inspectLegacyEvidence(root: string, project: LegacyImportProject): Promise<LegacyImportEvidence> {
  const printGuidance: NonNullable<LegacyImportEvidence['printGuidance']> = [];
  const evidence: LegacyImportEvidence = { source: [], author: [], threeMf: [], printGuidance };
  for (const file of project.files) {
    const path = file.originalPath;
    if (isArchiveOrBackup(path)) continue;
    const name = basename(path).toLowerCase();
    const readme = /^readme(?:\.(?:md|txt|rst))?$/.test(name);
    const sidecar = isSourceSidecar(path);
    const threeMf = name.endsWith('.3mf');
    if (!sidecar && !readme && !threeMf) continue;
    const opened = await openLibraryFile(root, project.sourcePath ? `${project.sourcePath}/${path}` : path);
    try {
      if (threeMf) {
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
        const addUrl = (candidate: unknown) => {
          if (typeof candidate !== 'string') return;
          try {
            const { url, canonicalUrl } = importSource(candidate);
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
          try { sidecarUrls(path, bytes.subarray(0, bytesRead)).forEach(addUrl); }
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
