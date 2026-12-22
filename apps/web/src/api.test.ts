import { afterEach, expect, it, vi } from 'vitest';
import { apiRequest } from './api.js';

afterEach(() => vi.unstubAllGlobals());

it('preserves the HTTP status without displaying proxy HTML or losing structured conflicts', async () => {
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(new Response('<html>private diagnostic</html>', { status: 413 }))
    .mockResolvedValueOnce(Response.json({ error: 'Changed', code: 'file_unavailable', currentRevision: 0 }, { status: 409 })));
  await expect(apiRequest('/upload')).rejects.toMatchObject({
    status: 413, message: expect.stringMatching(/^Request failed \(HTTP 413\): the server returned a non-JSON response\./),
  });
  await expect(apiRequest('/requests')).rejects.toMatchObject({
    status: 409, message: 'Changed', code: 'file_unavailable', currentRevision: 0,
  });
});

it('keeps upload bytes and headers intact and accepts an empty successful reply', async () => {
  const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
  vi.stubGlobal('fetch', fetch);
  const body = new Blob(['solid']);
  const headers = new Headers({ 'Content-Type': 'application/octet-stream', 'X-Operator-Id': 'operator' });
  await expect(apiRequest('/upload', { method: 'POST', body, headers })).resolves.toBeUndefined();
  const init = fetch.mock.calls[0][1];
  expect(init.body).toBe(body);
  expect(new Headers(init.headers).get('x-operator-id')).toBe('operator');
  expect(new Headers(init.headers).get('content-type')).toBe('application/octet-stream');
});
