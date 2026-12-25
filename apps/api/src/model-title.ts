import { get } from 'node:https';
import { resolve4 } from 'node:dns/promises';
import { isIPv4 } from 'node:net';
import ipaddr from 'ipaddr.js';
import { parse } from 'parse5';
import type { ImportSource } from '@print-pantry/contracts';
import { importSource } from './import-sources.js';

function modelTitle(html: string) {
  const head = parse(html).childNodes.find(n => n.nodeName === 'html' && 'childNodes' in n);
  if (!head || !('childNodes' in head)) return null;
  const children = head.childNodes.find(n => n.nodeName === 'head');
  if (!children || !('childNodes' in children)) return null;
  let title = '';
  for (const node of children.childNodes) {
    if (!('attrs' in node)) continue;
    if (node.tagName === 'meta' && node.attrs.some(a => a.name === 'property' && a.value === 'og:title')) {
      const content = node.attrs.find(a => a.name === 'content')?.value;
      if (content) { title = content; break; }
    }
    if (node.tagName === 'title') title = node.childNodes.map(c => 'value' in c ? c.value : '').join('');
  }
  title = title.replace(/\s+/g, ' ').trim().replace(/\s+[-|–]\s+(MakerWorld|Printables(?:\.com)?|Thingiverse|Thangs).*$/i, '');
  return validTitle(title);
}

function validTitle(title: string) {
  return !title || title.length > 256 || /[\p{Cc}\p{Cf}]/u.test(title) ||
    /^(just a moment|access denied|robot check|sign in|404\b|not found|captcha|makerworld$|thingiverse$|printables$|thangs$)/i.test(title) ? null : title;
}

// Pin the socket to a public address. Keep the original hostname for TLS and HTTP.
async function page(url: URL, signal: AbortSignal): Promise<{ html?: string; redirect?: string }> {
  const address = (await resolve4(url.hostname)).find(ip => isIPv4(ip) && ipaddr.parse(ip).range() === 'unicast');
  if (!address) throw new Error('No public address');
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const req = get(url, {
      signal, agent: false, family: 4, lookup: (_host, _options, done) => done(null, address, 4),
      headers: { Accept: 'text/html', 'Accept-Encoding': 'identity', 'User-Agent': 'PrintPantry/1.0 (model title lookup)' },
    }, response => {
      const status = response.statusCode ?? 0;
      if (status >= 300 && status < 400 && response.headers.location) {
        resolve({ redirect: response.headers.location });
        response.destroy();
        return;
      }
      if (status !== 200 || !/^text\/html(?:\s*;|$)/i.test(response.headers['content-type'] ?? '')) {
        reject(new Error('Page unavailable'));
        response.destroy();
        return;
      }
      const chunks: Buffer[] = [];
      let remaining = 128 * 1024;
      const finish = () => resolve({ html: Buffer.concat(chunks).toString('utf8') });
      response.on('error', reject);
      response.on('data', (chunk: Buffer) => {
        chunks.push(chunk.subarray(0, remaining));
        remaining -= chunk.length;
        if (remaining <= 0 || /<\/head>/i.test(chunk.toString('utf8'))) {
          finish();
          response.destroy();
        }
      });
      response.on('end', finish);
    });
    req.on('error', reject);
  });
}

let active = 0;
export async function lookupModelTitle(source: ImportSource, isolated = false) {
  if (!source.modelId || source.provider === 'other' || active >= 4) return null;
  const signal = AbortSignal.timeout(3500);
  const timeout = new Promise<null>(resolve => signal.addEventListener('abort', () => resolve(null), { once: true }));
  let url = new URL(source.canonicalUrl);
  active++;
  try {
    if (isolated) {
      const response = await fetch('http://model-titles:3001/title', {
        method: 'POST', redirect: 'error', signal, headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: source.canonicalUrl }),
      });
      if (!response.ok) throw new Error('Title service unavailable');
      const result: unknown = await response.json();
      if (result && typeof result === 'object' && 'title' in result) {
        if (result.title === null) return null;
        if (typeof result.title === 'string') return validTitle(result.title);
      }
      throw new Error('Invalid title service response');
    }
    for (let redirects = 0; redirects <= 2; redirects++) {
      const result = await Promise.race([page(url, signal), timeout]);
      if (!result?.redirect) return result?.html ? modelTitle(result.html) : null;
      const next = new URL(result.redirect, url);
      if (next.origin !== url.origin || next.username || next.password || importSource(next.href).key !== source.key) return null;
      next.search = next.hash = '';
      url = next;
    }
    return null;
  } finally { active--; }
}
