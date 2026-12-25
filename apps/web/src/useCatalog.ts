import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import type { CatalogPage } from '@print-pantry/contracts';
import { apiRequest, errorMessage } from './api.js';

const emptyFilters = { searchTerm: '', category: '', fileType: '' };
const pageSize = 12;

function readFilters(search: string) {
  const params = new URLSearchParams(search);
  return { searchTerm: params.get('q') ?? '', category: params.get('category') ?? '', fileType: params.get('fileType') ?? '' };
}

export function useCatalog(active: boolean) {
  const location = useLocation();
  const navigate = useNavigate();
  const [search, setSearch] = useState(active ? location.search : '');
  const filters = readFilters(search);
  const [searchText, setSearchText] = useState(filters.searchTerm);
  const origin = useRef<{ key: string; id: string; scroll: number } | null>(null);
  const [{ page, snapshot }, setPage] = useState<{ page: number; snapshot?: string }>({ page: 1 });
  const [catalog, setCatalog] = useState<CatalogPage | null>(null);
  const [catalogError, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const catalogEndRef = useRef<HTMLDivElement>(null);
  const catalogLoading = active && !catalogError && catalog?.page !== page;
  const hasMore = !!catalog && catalog.page * catalog.pageSize < catalog.total;

  function invalidate() {
    setCatalog(null);
    setPage({ page: 1 });
    setError('');
    setRetry(value => value + 1);
  }

  function filter(changes: Partial<typeof filters>) {
    const { searchTerm, category, fileType } = { ...filters, ...changes };
    const params = new URLSearchParams(search);
    for (const [key, value] of Object.entries({ q: searchTerm, category, fileType })) {
      if (value) params.set(key, value);
      else params.delete(key);
    }
    if (changes.searchTerm !== undefined) setSearchText(changes.searchTerm);
    const next = params.size ? `?${params}` : '';
    if (next === search) invalidate();
    else navigate({ pathname: location.pathname, search: next });
  }

  // Keep pages while viewing a project, but never append them to another query on Back.
  if (active && location.search !== search) {
    setSearch(location.search);
    const nextTerm = readFilters(location.search).searchTerm;
    if (nextTerm !== filters.searchTerm) setSearchText(nextTerm);
    invalidate();
  }

  function rememberProject(id: string) {
    origin.current = { key: location.key, id, scroll: window.scrollY };
  }

  useLayoutEffect(() => {
    const from = origin.current;
    if (!active || !from || (!catalog && !catalogError)) return;
    origin.current = null;
    if (location.key !== from.key) return;
    const link = document.getElementById(`project-${from.id}`);
    if (!link) {
      document.getElementById('catalog-heading')?.focus();
      return;
    }
    link.focus({ preventScroll: true });
    if (window.scrollY !== from.scroll) window.scrollTo(0, from.scroll);
  }, [active, location.key, catalog, catalogError]);

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    const filters = readFilters(search);
    const params = new URLSearchParams({ q: filters.searchTerm, page: String(page), pageSize: String(pageSize) });
    if (filters.category) params.set('category', filters.category);
    if (filters.fileType) params.set('fileType', filters.fileType);
    apiRequest<CatalogPage>(`/api/catalog/projects?${params}`, { signal: controller.signal })
      .then(result => {
        if (controller.signal.aborted) return;
        setError('');
        if (page > 1 && result.snapshot !== snapshot) {
          setCatalog(null);
          setPage({ page: 1 });
          return;
        }
        setCatalog(current => {
          if (page === 1 || !current) return result;
          const items = new Map(current.items.map(project => [project.id, project]));
          for (const project of result.items) items.set(project.id, project);
          return { ...result, items: [...items.values()] };
        });
      })
      .catch((reason: unknown) => { if (!controller.signal.aborted) setError(errorMessage(reason)); });
    return () => controller.abort();
  }, [active, search, page, retry, snapshot]);

  useEffect(() => {
    const target = catalogEndRef.current;
    if (!active || !target || catalogLoading || catalogError || !hasMore || typeof IntersectionObserver === 'undefined') return;
    let observing = true;
    const observer = new IntersectionObserver(entries => {
      if (observing && entries.some(entry => entry.isIntersecting)) {
        observer.disconnect();
        setPage({ page: page + 1, snapshot: catalog?.snapshot });
      }
    }, { rootMargin: '500px 0px' });
    observer.observe(target);
    return () => { observing = false; observer.disconnect(); };
  }, [active, catalogLoading, catalogError, hasMore, page, catalog?.snapshot]);

  return {
    ...filters, searchText, setSearchText, filter, clearFilters: () => filter(emptyFilters), invalidate, rememberProject,
    catalog, catalogError, catalogLoading, catalogEndRef, hasMore, loadMore: () => setPage({ page: page + 1, snapshot: catalog?.snapshot }),
    retry: () => { setError(''); setRetry(value => value + 1); },
  };
}
