import { useEffect, useRef, useState } from 'react';
import type { CatalogPage } from '@print-pantry/contracts';
import { apiRequest, errorMessage } from './api.js';

const emptyFilters = { searchTerm: '', category: '', fileType: '' };
const pageSize = 12;

export function useCatalog(active: boolean) {
  const [filters, setFilters] = useState(emptyFilters);
  const [searchText, setSearchText] = useState('');
  const [{ page, snapshot }, setPage] = useState<Pick<CatalogPage, 'page'> & { snapshot?: string }>({ page: 1 });
  const [catalog, setCatalog] = useState<CatalogPage | null>(null);
  const [catalogError, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const catalogEndRef = useRef<HTMLDivElement>(null);
  const catalogLoading = active && !catalogError && catalog?.page !== page;
  const hasMore = !!catalog && page * catalog.pageSize < catalog.total;

  function invalidate() {
    setCatalog(null);
    setPage({ page: 1 });
    setError('');
    setRetry(value => value + 1);
  }

  function filter(changes: Partial<typeof filters>) {
    setFilters(current => ({ ...current, ...changes }));
    if (changes.searchTerm !== undefined) setSearchText(changes.searchTerm);
    invalidate();
  }

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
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
  }, [active, filters, page, retry, snapshot]);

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
    ...filters, searchText, setSearchText, filter, clearFilters: () => filter(emptyFilters), invalidate,
    catalog, catalogError, catalogLoading, catalogEndRef, hasMore, loadMore: () => setPage({ page: page + 1, snapshot: catalog?.snapshot }),
    retry: () => { setError(''); setRetry(value => value + 1); },
  };
}
