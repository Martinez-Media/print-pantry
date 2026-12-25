import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { importSource } from './import-sources.js';
import { lookupModelTitle } from './model-title.js';
import { titleWorker } from './model-title-worker.js';

const { resolve4, get } = vi.hoisted(() => ({ resolve4: vi.fn(), get: vi.fn() }));
vi.mock('node:dns/promises', () => ({ resolve4 }));
vi.mock('node:https', () => ({ get }));
const source = importSource('https://makerworld.com/en/models/123-desk?from=private#profileId-42');

function reply(html: string, location?: string, type = 'text/html; charset=utf-8') {
  get.mockImplementationOnce((_url, _options, callback) => {
    callback(Object.assign(Readable.from([Buffer.from(html)]), {
      statusCode: location ? 302 : 200, headers: { location, 'content-type': type },
    }));
    return new EventEmitter();
  });
}

afterEach(() => { vi.resetAllMocks(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('delegates only a recognized canonical identity and never retries directly on worker failure', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ title: 'Desk tray' }))
    .mockResolvedValueOnce(Response.json({ title: 'Just a moment...' }))
    .mockResolvedValueOnce(new Response(null, { status: 502 }));
  vi.stubGlobal('fetch', fetch);
  expect(await lookupModelTitle(importSource('https://example.invalid/model/1'), true)).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
  expect(await lookupModelTitle(source, true)).toBe('Desk tray');
  expect(fetch).toHaveBeenCalledWith('http://model-titles:3001/title', {
    method: 'POST', redirect: 'error', signal: expect.any(AbortSignal), headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: source.canonicalUrl }),
  });
  expect(await lookupModelTitle(source, true)).toBeNull();
  await expect(lookupModelTitle(source, true)).rejects.toThrow('Title service unavailable');
  expect(resolve4).not.toHaveBeenCalled();
});

it('accepts only canonical model pages at the worker and uses the same public-address checks', async () => {
  const worker = titleWorker();
  const request = (payload: object) => worker.inject({ method: 'POST', url: '/title', payload });
  try {
    for (const payload of [{ url: source.url }, { url: 'https://example.invalid/' }, { url: 'https://makerworld.com/' },
      { url: 'https://localhost/' }, { url: source.canonicalUrl, extra: 'private' }]) {
      expect((await request(payload)).statusCode).toBe(400);
    }
    expect(resolve4).not.toHaveBeenCalled();
    resolve4.mockResolvedValueOnce(['192.168.0.1']).mockResolvedValueOnce(['93.184.216.34']);
    expect((await request({ url: source.canonicalUrl })).statusCode).toBe(502);
    expect(get).not.toHaveBeenCalled();
    reply('<title>Desk tray - MakerWorld</title>');
    expect((await request({ url: source.canonicalUrl })).json()).toEqual({ title: 'Desk tray' });
  } finally { await worker.close(); }
});

it('requests only the canonical public model, pins each connection and prefers the decoded sharing title', async () => {
  resolve4.mockResolvedValue(['10.0.0.1', '93.184.216.34']);
  reply('', '/en/models/123-tray?tracking=1');
  reply('<title>Ignored</title><meta property="og:title" content="Desk &amp; Tray - MakerWorld">');
  expect(await lookupModelTitle(source)).toBe('Desk & Tray');
  expect(get.mock.calls.map(([url]) => url.href)).toEqual([source.canonicalUrl, `${source.canonicalUrl}-tray`]);
  for (const [, options] of get.mock.calls) {
    const done = vi.fn();
    options.lookup('makerworld.com', {}, done);
    expect(done).toHaveBeenCalledWith(null, '93.184.216.34', 4);
  }
});

it('skips unknown sites, other models, cross-site redirects and non-public addresses', async () => {
  expect(await lookupModelTitle(importSource('https://example.invalid/models/123'))).toBeNull();
  expect(resolve4).not.toHaveBeenCalled();
  resolve4.mockResolvedValue(['93.184.216.34']);
  for (const url of ['https://example.invalid/models/123', '/en/models/124', 'https://user@makerworld.com/en/models/123']) {
    reply('', url);
    expect(await lookupModelTitle(source)).toBeNull();
  }
  reply('', '/en/models/123-tray');
  resolve4.mockResolvedValueOnce(['93.184.216.34']).mockResolvedValue(['127.0.0.1', '192.168.1.4', '169.254.1.1', '::1', '0.0.0.0']);
  await expect(lookupModelTitle(source)).rejects.toThrow('No public address');
  expect(get).toHaveBeenCalledTimes(4);
});

it('bounds page reads and ignores challenge pages, non-HTML and timeouts', async () => {
  resolve4.mockResolvedValue(['93.184.216.34']);
  reply('<title>Tray | Printables.com</title>');
  expect(await lookupModelTitle(source)).toBe('Tray');
  reply('<title>Just a moment...</title>');
  expect(await lookupModelTitle(source)).toBeNull();
  reply(`<!--${'a'.repeat(131072)}--><title>Too late</title>`);
  expect(await lookupModelTitle(source)).toBeNull();
  reply('<title>Wrong type</title>', undefined, 'application/json');
  await expect(lookupModelTitle(source)).rejects.toThrow('Page unavailable');
  const controller = new AbortController();
  vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
  resolve4.mockReturnValueOnce(new Promise(() => {}));
  const pending = lookupModelTitle(source);
  controller.abort();
  expect(await pending).toBeNull();
});
