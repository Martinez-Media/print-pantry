import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { useCatalog } from './useCatalog.js';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function response(page: number, ...ids: string[]) {
  return { ok: true, json: async () => ({ page, pageSize: 12, total: 13, items: ids.map(id => ({ id })) }) };
}

it('restarts rather than combining pages when a concurrent insert shifts the alphabetical boundary', async () => {
  const page = (snapshot: string, number: number, ...ids: string[]) =>
    Response.json({ snapshot, page: number, pageSize: 2, total: snapshot === 'old' ? 4 : 5, items: ids.map(id => ({ id })) });
  let finish!: (response: Response) => void;
  const last = new Promise<Response>(resolve => { finish = resolve; });
  const fetch = vi.fn().mockResolvedValueOnce(page('old', 1, 'b', 'c'))
    .mockResolvedValueOnce(page('new', 2, 'c', 'd'))
    .mockResolvedValueOnce(page('new', 1, 'a', 'b'))
    .mockResolvedValueOnce(page('new', 2, 'c', 'd'))
    .mockReturnValueOnce(last);
  vi.stubGlobal('fetch', fetch);
  const { result } = renderHook(() => useCatalog(true), { wrapper: MemoryRouter });
  await waitFor(() => expect(result.current.catalog?.snapshot).toBe('old'));
  act(() => result.current.loadMore());
  await waitFor(() => expect(result.current.catalog?.snapshot).toBe('new'));
  expect(result.current.catalog?.page).toBe(1);
  act(() => result.current.loadMore());
  await waitFor(() => expect(result.current.catalog?.page).toBe(2));
  act(() => result.current.loadMore());
  expect(result.current.catalogLoading).toBe(true);
  expect(result.current.hasMore).toBe(true);
  finish(page('new', 3, 'e'));
  await waitFor(() => expect(result.current.catalog?.items.map(item => item.id)).toEqual(['a', 'b', 'c', 'd', 'e']));
  expect(result.current.hasMore).toBe(false);
});

it('ignores a late append when invalidating a filtered catalog offscreen', async () => {
  let resolve!: (value: ReturnType<typeof response>) => void;
  const append = new Promise<ReturnType<typeof response>>(done => { resolve = done; });
  const fetch = vi.fn().mockResolvedValueOnce(response(1, 'old')).mockReturnValueOnce(append)
    .mockResolvedValueOnce(response(1, 'edited'));
  vi.stubGlobal('fetch', fetch);
  const { result, rerender } = renderHook(active => useCatalog(active), { initialProps: false, wrapper: MemoryRouter });
  act(() => result.current.filter({ searchTerm: 'lamp', category: 'Home' }));
  rerender(true);
  await waitFor(() => expect(result.current.catalog?.page).toBe(1));
  act(() => result.current.loadMore());
  rerender(false);
  act(() => result.current.invalidate());
  expect(fetch.mock.calls[1][1].signal.aborted).toBe(true);
  await act(async () => { resolve(response(2, 'late')); await append; });
  expect(result.current.catalog).toBeNull();
  expect(fetch).toHaveBeenCalledTimes(2);
  rerender(true);
  await waitFor(() => expect(result.current.catalog?.items).toEqual([{ id: 'edited' }]));
  expect(fetch.mock.calls[2][0]).toBe('/api/catalog/projects?q=lamp&page=1&pageSize=12&category=Home');
});
