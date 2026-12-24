import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { importSource } from './import-sources.js';
import { lookupModelTitle } from './model-title.js';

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

afterEach(() => { vi.resetAllMocks(); vi.restoreAllMocks(); });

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
