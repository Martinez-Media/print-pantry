import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { App } from './App.js';
import { GalleryPreview, ProjectPreview } from './ProjectPreview.js';
import { ModelPalette } from './ModelPalette.js';

const project = {
  id: 'desk-organizer',
  name: 'Desk Organizer',
  category: 'Home',
  subcategory: 'Office',
  description: 'A tidy tray for your desk.',
  tags: ['organizer', 'desk'],
  previewUrl: null,
  available: true,
  assetCount: 2,
  clientPath: '/print-library/Home/Desk Organizer',
};
const detail = {
  ...project,
  metadataVersion: 'snapshot-1',
  englishTitle: null,
  designer: 'Pantry Studio',
  sourceUrl: 'https://example.test/model',
  license: 'CC BY',
  notes: 'Print the feet in a flexible material.',
  isBoundary: false,
  files: [
    {
      id: 'asset-2',
      versionId: 'version-2',
      name: 'part-2.stl',
      relativePath: 'Parts/part-2.stl',
      variant: 'Small',
      fileType: 'mesh',
      extension: '.stl',
      size: 1024,
      available: true,
      clientPath: '/print-library/Home/Desk Organizer/Parts/part-2.stl',
      downloadUrl: '/api/catalog/assets/asset-2/download',
      previewUrl: null,
      geometryUrl: '/api/catalog/assets/asset-2/geometry',
    },
    {
      id: 'asset-10',
      versionId: 'version-10',
      name: 'part-10.stl',
      relativePath: 'Parts/part-10.stl',
      variant: 'Large',
      fileType: 'mesh',
      extension: '.stl',
      size: 2048,
      available: true,
      clientPath: '/print-library/Home/Desk Organizer/Parts/part-10.stl',
      downloadUrl: '/api/catalog/assets/asset-10/download',
      previewUrl: null,
      geometryUrl: '/api/catalog/assets/asset-10/geometry',
    },
    {
      id: 'asset-missing',
      versionId: 'version-missing',
      name: 'missing.stl',
      relativePath: 'Parts/missing.stl',
      variant: null,
      fileType: 'mesh',
      extension: '.stl',
      size: 0,
      available: false,
      clientPath: null,
      downloadUrl: null,
      previewUrl: null,
    },
    {
      id: 'asset-readme',
      versionId: 'version-readme',
      name: 'README.md',
      relativePath: 'README.md',
      variant: null,
      fileType: 'document',
      extension: '.md',
      size: 512,
      available: true,
      clientPath: '/print-library/Home/Desk Organizer/README.md',
      downloadUrl: '/api/catalog/assets/asset-readme/download',
      previewUrl: null,
    },
  ],
};
const printRequest = {
  id: 'request-1',
  projectId: 'desk-organizer',
  projectName: 'Desk Organizer',
  requester: { id: 'u-1', username: 'maker', role: 'requester' },
  status: 'requested',
  quantity: 2,
  material: 'PLA',
  color: 'sage green',
  notes: 'Matte finish please.',
  createdAt: '2026-10-02T10:00:00.000Z',
  updatedAt: '2026-10-02T10:00:00.000Z',
  selected: [{
    assetId: 'asset-2',
    versionId: 'version-2',
    name: 'part-2.stl',
    relativePath: 'Parts/part-2.stl',
    variant: 'Small',
    available: true,
    unavailableReason: null,
    downloadUrl: '/api/catalog/assets/asset-2/download',
  }],
};
const printRequestDetail = {
  ...printRequest,
  history: [{
    id: 'history-1',
    actor: { id: 'operator-1', username: 'operator', role: 'operator' },
    action: 'approve',
    fromStatus: 'requested',
    toStatus: 'queued',
    fromPosition: null,
    toPosition: 1,
    note: 'Ready for the next batch.',
    createdAt: '2026-10-03T10:00:00.000Z',
  }, {
    id: 'history-2',
    actor: { id: 'operator-1', username: 'operator', role: 'operator' },
    action: 'reorder',
    fromStatus: 'queued',
    toStatus: 'queued',
    fromPosition: 2,
    toPosition: 1,
    note: null,
    createdAt: '2026-10-03T11:00:00.000Z',
  }],
};
const queuedRequests = [
  { ...printRequest, id: 'queue-1', status: 'queued', projectName: 'Desk Organizer' },
  { ...printRequest, id: 'queue-2', status: 'queued', projectName: 'Reading Lamp' },
];

function jsonResponse(body: unknown, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as Response;
}

function listResponse(page = 1, items = [project], total = 1) {
  return { items, total, page, pageSize: 12, categories: ['Home', 'Toys'], fileTypes: ['mesh', 'source'] };
}

function mockApi(role: 'operator' | 'requester' = 'requester', options: { legacyQueue?: boolean; restricted?: boolean; recommended?: boolean; queueConflict?: boolean; sourceUnavailable?: boolean; storageKind?: 'managed' | 'legacy'; isBoundary?: boolean } = {}) {
  const calls: Array<{ path: string; init?: RequestInit }> = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    calls.push({ path, init });
    const method = init?.method || 'GET';
    if (path === '/api/auth/me') return jsonResponse({ message: 'Sign in required' }, 401);
    if (path === '/api/auth/login') return jsonResponse({ user: { id: 'u-1', username: 'maker', role, canAccessSourceFiles: !options.restricted } });
    if (path === '/api/print-settings') return jsonResponse({ revision: 4, printers: [], swatches: [{id: 'sage', version: 'sage-v1', material: 'PETG', color: 'Sage', hex: '#708070', available: true}] });
    if (path.endsWith('/print-options')) return jsonResponse({ revision: 4, items: options.recommended ? [{ id: 'kit', version: 'kit-v1', name: 'Complete set', available: true, isDefault: true, selected: [] }] : [] });
    if (path.endsWith('/source-discovery')) return jsonResponse({ links: [], preview: null });
    if (path === '/api/fulfillments') return jsonResponse(method === 'POST' ? { submission: { id: 'pending-1' } } : {items: []});
    if (path === '/api/auth/logout') return jsonResponse(undefined, 204);
    if (path.startsWith('/api/imports?')) return jsonResponse({ items: [], page: 1, pageSize: 12, total: 0 });
    if (path === '/api/library/imports') return jsonResponse({ configured: true, sessions: [] });
    if (path.startsWith('/api/library/management?')) return jsonResponse({
      items: [], total: 0, page: 1, pageSize: 50, summary: { legacy: 0, managed: 0, missing: 0 }, plans: [],
    });
    if (path === '/api/library/legacy-scan') return jsonResponse({ configured: false, scan: { state: 'never', lastError: null, errors: [] } });
    if (path.startsWith('/api/catalog/projects?')) {
      const url = new URL(path, 'http://localhost');
      const requestedPage = Number(url.searchParams.get('page'));
      const query = url.searchParams.get('q');
      const selectedCategory = url.searchParams.get('category');
      const selectedFileType = url.searchParams.get('fileType');
      if (requestedPage > 1) {
        return jsonResponse(listResponse(requestedPage, [{ ...project, id: 'lamp', name: 'Reading Lamp' }], 13));
      }
      if (query) {
        return jsonResponse(listResponse(1, [{ ...project, name: 'Search result' }], 1));
      }
      if (selectedCategory || selectedFileType) return jsonResponse(listResponse(1, [project], 1));
      return jsonResponse(listResponse(1, [project, { ...project, id: 'vase', name: 'Ceramic Vase' }], 13));
    }
    if (path.startsWith('/api/catalog/assets/asset-2/geometry')) {
      return jsonResponse({
        triangles: [[[0, 0, 0], [1, 0, 0], [0, 1, 0]]],
        sampled: true,
      });
    }
    if (path === '/api/catalog/projects/desk-organizer' && method === 'PATCH') return jsonResponse({ project: detail });
    if (path === '/api/catalog/projects/desk-organizer') return jsonResponse({ project: { ...detail,
      ...(options.storageKind ? { storageKind: options.storageKind } : {}), ...(options.isBoundary !== undefined ? { isBoundary: options.isBoundary } : {}) } });
    if (path === '/api/requests' && method === 'POST') return jsonResponse({ request: printRequest, revision: 1 });
    if (path.startsWith('/api/requests/mine?') || path === '/api/requests/work') {
      const request = options.sourceUnavailable ? {
        ...printRequest,
        selected: [{ ...printRequest.selected[0], available: false, unavailableReason: 'asset_missing', downloadUrl: null }],
      } : printRequest;
      const queued = options.legacyQueue ? [{...queuedRequests[0], selected: [{...request.selected[0], available: false, unavailableReason: 'not_printable'}]}] : queuedRequests;
      if (path === '/api/requests/work') return jsonResponse({
        requests: [request, ...queued.map((item, index) => ({ ...item, queuePosition: index + 1 }))],
        pending: [], selectedNextId: 'queue-1', settings: { revision: 4, printers: [], swatches: [] },
      });
      return jsonResponse({ active: [request], history: { items: [], total: 0, page: 1, pageSize: 20 }, pending: [] });
    }
    if (path === '/api/requests/queue') {
      if (method === 'PUT' && options.queueConflict) return jsonResponse({ message: 'Queue changed' }, 409);
      const queued = options.legacyQueue ? [{...queuedRequests[0], selected: [{...printRequest.selected[0], available: false, unavailableReason: 'not_printable'}]}] : queuedRequests;
      return jsonResponse({ items: queued, revision: 4, selectedNextId: 'queue-1' });
    }
    if (path === '/api/requests/queue/next' && method === 'POST') return jsonResponse({ items: queuedRequests, revision: 5, selectedNextId: 'queue-2' });
    if (path === '/api/requests/request-1' && method === 'GET') return jsonResponse({ request: printRequestDetail });
    if (path.startsWith('/api/requests/') && method === 'PATCH') return jsonResponse({ request: printRequest, revision: 5 });
    return jsonResponse({ message: `Unexpected API request: ${method} ${path}` }, 404);
  });
  vi.stubGlobal('fetch', fetchMock);
  return { calls, fetchMock };
}

async function signIn(
  role: 'operator' | 'requester' = 'requester',
  options: Parameters<typeof mockApi>[1] = {},
  landingHeading: string | null = 'Browse projects',
) {
  const api = mockApi(role, options);
  render(<App />);
  await screen.findByRole('heading', { name: 'Welcome to the pantry' });
  fireEvent.change(screen.getByLabelText('Username'), { target: { value: 'maker' } });
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'pantry-pass' } });
  fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
  if (landingHeading) await screen.findByRole('heading', { name: landingHeading });
  return api;
}

afterEach(() => {
  cleanup();
  window.history.replaceState({}, '', '/');
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const galleryLink = (name: string) => screen.findByRole('link', { name: `Open ${name} · Available` });

async function openDesk() {
  fireEvent.click(await galleryLink('Desk Organizer'));
  await screen.findByRole('heading', { name: 'Desk Organizer' });
}

async function manageDesk() {
  await openDesk();
  projectTab('Manage');
}

function projectTab(name: string) {
  fireEvent.click(screen.getByRole('tab', { name }));
}

function chooseFiles() {
  projectTab('Request');
  pickPrintOption('Choose exact files');
}

function pickPrintOption(name: string) {
  fireEvent.click(screen.getByRole('button', { name: /^(Model |Choose a model )/ }));
  fireEvent.click(screen.getByRole('button', { name }));
}

it('signs in and shows the authenticated image-first catalog', async () => {
  const { calls } = await signIn();
  expect((await galleryLink('Desk Organizer')).getAttribute('href')).toBe('/projects/desk-organizer');
  expect(await galleryLink('Ceramic Vase')).toBeTruthy();
  expect(screen.getByText('13 projects')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Sign out' })).toBeTruthy();
  const initialQuery = new URL(calls.find(({ path }) => path.startsWith('/api/catalog/projects?'))!.path, 'http://localhost').searchParams;
  expect(initialQuery.has('category')).toBe(false);
  expect(initialQuery.has('fileType')).toBe(false);
  fireEvent.click(screen.getAllByRole('button', {name: 'Search for tag organizer'})[0]);
  await galleryLink('Search result');
  expect(calls.some(({path}) => path.includes('q=organizer'))).toBe(true);
});

it('offers library management to operators and routes there without loading the catalog', async () => {
  window.history.replaceState({}, '', '/manage-library');
  const { calls } = await signIn('operator', {}, 'Settings');
  const nav = screen.getByRole('navigation', { name: 'Settings sections' });
  expect(within(nav).getByRole('link', { name: 'Library' }).getAttribute('aria-current')).toBe('page');
  expect(screen.getByText('Advanced').closest('details')?.open).toBe(false);
  fireEvent.click(screen.getByText('Advanced'));
  expect(screen.getByRole('link', { name: 'Bulk import' }).getAttribute('href')).toBe('/import-library');
  await screen.findByText('0 legacy projects · 0 managed projects · 0 catalog projects marked missing');
  expect(calls.some(({ path }) => path.startsWith('/api/library/management?'))).toBe(true);
  expect(calls.some(({ path }) => path.startsWith('/api/catalog/projects?'))).toBe(false);
});

it('blocks direct library-management navigation for requesters without sending operator API requests', async () => {
  window.history.replaceState({}, '', '/manage-library');
  const { calls } = await signIn('requester', {}, null);
  expect((await screen.findByRole('alert')).textContent).toContain('requires operator access');
  expect(screen.queryByRole('link', { name: 'Settings' })).toBeNull();
  expect(calls.some(({ path }) => path.startsWith('/api/library/'))).toBe(false);
});

it('opens guided library import for operators without scanning automatically', async () => {
  window.history.replaceState({}, '', '/import-library');
  const { calls } = await signIn('operator', {}, 'Import library');
  expect(await screen.findByRole('button', { name: 'Browse folders' })).toBeTruthy();
  expect(calls.some(({ path }) => path === '/api/library/imports')).toBe(true);
  expect(calls.some(({ path, init }) => path.startsWith('/api/library/') && init?.method === 'POST')).toBe(false);
  expect(calls.some(({ path }) => path.startsWith('/api/catalog/projects?'))).toBe(false);
});

it('blocks guided library import for requesters without calling operator endpoints', async () => {
  window.history.replaceState({}, '', '/import-library');
  const { calls } = await signIn('requester', {}, null);
  expect((await screen.findByRole('alert')).textContent).toContain('requires operator access');
  expect(calls.some(({ path }) => path.startsWith('/api/library/'))).toBe(false);
});

it('lets household members request a model by link without file controls', async () => {
  await signIn();
  fireEvent.click(screen.getByRole('link', { name: 'Request from a link' }));
  await screen.findByRole('heading', { name: 'Model links' });
  expect(window.location.pathname).toBe('/imports');
  expect(screen.getByRole('link', { name: 'Model links' }).getAttribute('aria-current')).toBe('page');
  expect(screen.queryByLabelText('Files or ZIP archives')).toBeNull();
  expect(screen.getByLabelText('Source URL')).toBeTruthy();
  fireEvent.click(screen.getByRole('link', { name: 'Library' }));
  await screen.findByRole('heading', { name: 'Browse projects' });
  fireEvent.click(screen.getByRole('link', { name: 'Model links' }));
  await screen.findByRole('heading', { name: 'Model links' });
});

it('searches, filters, and appends more projects without replacing the grid', async () => {
  const { calls } = await signIn();
  fireEvent.change(screen.getByRole('textbox', { name: 'Search projects' }), { target: { value: 'basket' } });
  fireEvent.click(screen.getByRole('button', { name: 'Search' }));
  expect(await galleryLink('Search result')).toBeTruthy();
  await waitFor(() => expect(calls.some(({ path }) => new URL(path, 'http://localhost').searchParams.get('q') === 'basket')).toBe(true));

  fireEvent.change(screen.getByRole('combobox', { name: 'Filter by category' }), { target: { value: 'Home' } });
  await waitFor(() => expect(calls.some(({ path }) => new URL(path, 'http://localhost').searchParams.get('category') === 'Home')).toBe(true));
  fireEvent.change(screen.getByRole('combobox', { name: 'Filter by file type' }), { target: { value: 'mesh' } });
  await waitFor(() => expect(calls.some(({ path }) => new URL(path, 'http://localhost').searchParams.get('fileType') === 'mesh')).toBe(true));

  fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
  expect(await galleryLink('Desk Organizer')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
  expect(await galleryLink('Reading Lamp')).toBeTruthy();
  expect(await galleryLink('Desk Organizer')).toBeTruthy();
  expect(screen.getByText('All 13 projects loaded')).toBeTruthy();
  expect(screen.queryByRole('navigation', { name: 'Project pages' })).toBeNull();
  expect(calls.some(({ path }) => new URL(path, 'http://localhost').searchParams.get('page') === '2')).toBe(true);
});

it('restores applied URL filters, gallery focus and scroll on return from a project', async () => {
  window.history.replaceState({}, '', '/?q=desk&category=Home&fileType=mesh');
  const { calls } = await signIn();
  const link = await galleryLink('Search result');
  expect(screen.getByLabelText('Search projects')).toHaveProperty('value', 'desk');
  expect(calls.some(c => c.path.includes('q=desk&page=1&pageSize=12&category=Home&fileType=mesh'))).toBe(true);
  vi.stubGlobal('scrollY', 530);
  const scroll = vi.fn();
  vi.stubGlobal('scrollTo', scroll);
  link.focus();
  fireEvent.click(link);
  await waitFor(() => expect(document.activeElement?.id).toBe('detail-title'));
  vi.stubGlobal('scrollY', 0);
  projectTab('Request');
  fireEvent.click(screen.getByRole('button', { name: 'Back to results' }));
  expect(await galleryLink('Search result')).toBe(document.activeElement);
  expect(window.location.search).toBe('?q=desk&category=Home&fileType=mesh');
  expect(scroll).toHaveBeenLastCalledWith(0, 530);
  fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
  await galleryLink('Desk Organizer');
  expect(window.location.search).toBe('');
});

it('shows a naturally ordered project detail with file paths and download actions', async () => {
  await signIn();
  await openDesk();
  fireEvent.click(screen.getByText('Source files and downloads'));
  const requestSection = screen.getByRole('tabpanel', { name: 'Overview' });
  const fileTexts = within(requestSection).getAllByText(/^Parts\/part-/).map((element) => element.textContent);
  expect(fileTexts).toEqual(['Parts/part-2.stl', 'Parts/part-10.stl']);
  expect(within(requestSection).getAllByRole('link', { name: 'Download' })[0].getAttribute('href')).toBe('/api/catalog/assets/asset-2/download');
  const otherFilesSection = screen.getByRole('region', { name: 'Other Files' });
  expect(within(otherFilesSection).getByText('README.md')).toBeTruthy();
  expect(screen.queryByRole('checkbox', { name: /README\.md/ })).toBeNull();
  expect(within(requestSection).getByText(/Source unavailable/)).toBeTruthy();
  expect(screen.getByText('Pantry Studio')).toBeTruthy();
});

it('supports direct project links and browser history navigation', async () => {
  window.history.replaceState({}, '', '/projects/desk-organizer');
  await signIn('requester', {}, 'Desk Organizer');
  expect(await screen.findByRole('heading', { name: 'Desk Organizer' })).toBeTruthy();
  expect(window.location.pathname).toBe('/projects/desk-organizer');
  expect(screen.queryByRole('button', { name: 'Back to results' })).toBeNull();

  fireEvent.click(screen.getByRole('link', { name: 'Library' }));
  expect(await screen.findByRole('heading', { name: 'Browse projects' })).toBeTruthy();
  expect(window.location.pathname).toBe('/');

  window.history.back();
  expect(await screen.findByRole('heading', { name: 'Desk Organizer' })).toBeTruthy();
});

it('opens a bookmarked request and retains drafts across keyboard and pointer tab changes', async () => {
  window.history.replaceState({}, '', '/projects/desk-organizer?tab=request');
  await signIn('operator', { storageKind: 'managed' }, 'Desk Organizer');
  const request = screen.getByRole('tab', { name: 'Request', selected: true });
  fireEvent.change(screen.getByRole('textbox', { name: 'Notes' }), { target: { value: 'Two spares' } });
  fireEvent.keyDown(request, { key: 'End' });
  expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'Manage', selected: true }));
  expect(window.location.search).toBe('?tab=manage');
  expect(screen.getAllByRole('tabpanel')).toHaveLength(1);
  fireEvent.change(screen.getByLabelText('Designer'), { target: { value: 'In progress' } });
  fireEvent.keyDown(screen.getByRole('tab', { name: 'Manage' }), { key: 'ArrowRight' });
  expect(window.location.search).toBe('');
  expect(screen.getByRole('tabpanel', { name: 'Overview' })).toBeTruthy();
  projectTab('Request');
  expect(screen.getByRole('textbox', { name: 'Notes' })).toHaveProperty('value', 'Two spares');
  projectTab('Manage');
  expect(screen.getByLabelText('Designer')).toHaveProperty('value', 'In progress');
});

function mockWorker() {
  const workers: {
    postMessage: ReturnType<typeof vi.fn>; terminate: ReturnType<typeof vi.fn>;
    onmessage: (event: { data: unknown }) => void;
  }[] = [];
  vi.stubGlobal('Worker', class {
    postMessage = vi.fn();
    terminate = vi.fn();
    onmessage = vi.fn();
    constructor() { workers.push(this); }
  });
  return workers;
}

it('only loads a nearby gallery image and preserves its opaque URL', () => {
  let intersect!: (entries: { isIntersecting: boolean }[]) => void;
  const disconnect = vi.fn();
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback: typeof intersect) { intersect = callback; }
    observe = vi.fn();
    disconnect = disconnect;
  });
  const { container } = render(<GalleryPreview index={9} url="/api/previews/opaque?version=a%2Fb" />);
  expect(container.querySelector('img')).toBeNull();
  act(() => intersect([{ isIntersecting: true }]));
  expect(container.querySelector('img')?.getAttribute('src')).toBe('/api/previews/opaque?version=a%2Fb');
  expect(disconnect).toHaveBeenCalledOnce();
});

it('opens the detail model on demand, cancels stale work, and keeps the selected poster when WebGL is unavailable', async () => {
  const workers = mockWorker();
  const project = { ...detail, originalName: detail.name, englishTitle: null, previewUrl: '/project',
    files: detail.files.slice(0, 2).reverse().map(file => ({ ...file, fileType: 'mesh' as const, previewUrl: `/${file.id}`,
      geometryUrl: `/opaque/${file.id}?token=a%2Fb` })) };
  render(<ProjectPreview project={project} sourceAccess />);
  expect(screen.getByRole('img').getAttribute('src')).toBe('/project');
  expect(workers).toHaveLength(0);
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => null);
  fireEvent.click(screen.getByRole('button', { name: 'View in 3D' }));
  expect(workers[0].postMessage).toHaveBeenCalledWith('/opaque/asset-10?token=a%2Fb');
  fireEvent.change(screen.getByRole('combobox', { name: '3D model' }), { target: { value: 'asset-2' } });
  expect(workers[0].terminate).toHaveBeenCalledOnce();
  expect(workers[1].postMessage).toHaveBeenCalledWith('/opaque/asset-2?token=a%2Fb');
  act(() => workers[1].onmessage({ data: { positions: new Float32Array(9), sampled: false, dimensions: [1, 1, 0] } }));
  await screen.findByText(/3D graphics are unavailable/);
  expect(screen.getByRole('img').getAttribute('src')).toBe('/asset-2');
  expect(screen.queryByRole('button', { name: 'Reset view' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Retry preview' }));
  expect(workers[2].postMessage).toHaveBeenCalledWith('/opaque/asset-2?token=a%2Fb');
  fireEvent.click(screen.getByRole('button', { name: 'Show image' }));
  expect(workers[2].terminate).toHaveBeenCalledOnce();
});

it('keeps file-level exploration available and warns before showing a sampled preview', async () => {
  const workers = mockWorker();
  await signIn();
  await openDesk();
  fireEvent.click(screen.getByText('Source files and downloads'));
  expect(workers).toHaveLength(0);
  expect(screen.getByRole('button', { name: 'View in 3D' })).toBeTruthy();
  const exploreButton = await screen.findByRole('button', { name: 'Explore 3D preview for part-2.stl' });
  fireEvent.click(exploreButton);
  expect(workers[0].postMessage).toHaveBeenCalledWith('/api/catalog/assets/asset-2/geometry');
  act(() => workers[0].onmessage({ data: { positions: new Float32Array(9), sampled: true, dimensions: null } }));
  expect(await screen.findByRole('button', { name: 'View sample' })).toBeTruthy();
  expect(screen.queryByText(/model units/)).toBeNull();
  expect(screen.queryByRole('img', { name: /Interactive 3D preview/ })).toBeNull();
});

it('copies project and file paths when clipboard access succeeds', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  await signIn();
  await openDesk();
  fireEvent.click(screen.getByText('Source files and downloads'));
  fireEvent.click(await screen.findByRole('button', { name: 'Copy project path' }));
  expect(await screen.findByText(/project path copied/)).toBeTruthy();
  fireEvent.click(screen.getAllByRole('button', { name: 'Copy file path' })[0]);
  expect(await screen.findByText(/file path copied/)).toBeTruthy();
  expect(writeText).toHaveBeenCalledWith('/print-library/Home/Desk Organizer');
  expect(writeText).toHaveBeenCalledWith('/print-library/Home/Desk Organizer/Parts/part-2.stl');
});

it('shows a selectable manual fallback when clipboard writing is rejected', async () => {
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: vi.fn().mockRejectedValue(new Error('permission denied')) },
  });
  await signIn();
  await openDesk();
  fireEvent.click(await screen.findByRole('button', { name: 'Copy project path' }));
  expect((await screen.findByRole('status')).textContent).toContain('Clipboard access was blocked');
  expect((screen.getByRole('textbox', { name: 'Local path to copy manually' }) as HTMLInputElement).value)
    .toBe('/print-library/Home/Desk Organizer');
});

it('sends only changed metadata against the original snapshot and reloads from page one', async () => {
  const { calls, fetchMock } = await signIn('operator');
  expect(screen.queryByRole('button', { name: '↻ Rescan library' })).toBeNull();
  fireEvent.click(await screen.findByRole('button', { name: 'Load more' }));
  await galleryLink('Reading Lamp');
  await manageDesk();
  expect((screen.getByRole('button', { name: 'Save metadata' }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.change(screen.getByLabelText('Designer'), { target: { value: 'New Designer' } });
  fireEvent.change(screen.getByLabelText('English display title'), { target: { value: '  Updated title ' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save metadata' }));
  await screen.findByText('Project metadata saved.');
  const patch = calls.find(({ path, init }) => path === '/api/catalog/projects/desk-organizer' && init?.method === 'PATCH');
  expect(JSON.parse(String(patch?.init?.body))).toEqual({ metadataVersion: 'snapshot-1', designer: 'New Designer', englishTitle: 'Updated title' });
  expect(screen.queryByRole('button', { name: 'Set project boundary' })).toBeNull();
  expect(calls.some(({ path }) => path === '/api/catalog/rescan' || path === '/api/catalog/boundaries')).toBe(false);
  fetchMock.mockResolvedValueOnce(jsonResponse(listResponse(1, [{ ...project, name: 'Updated title' }])));
  fireEvent.click(screen.getByRole('link', { name: 'Library' }));
  await galleryLink('Updated title');
  expect(String(fetchMock.mock.calls.at(-1)?.[0])).toBe('/api/catalog/projects?q=&page=1&pageSize=12');
  expect(screen.queryByRole('link', { name: /Open Reading Lamp/ })).toBeNull();
  expect(screen.queryByRole('link', { name: /Open Desk Organizer/ })).toBeNull();
});

it('keeps a conflicting draft visible but requires explicit reload before another edit', async () => {
  const { fetchMock } = await signIn('operator');
  await manageDesk();
  fireEvent.change(screen.getByLabelText('Designer'), { target: { value: 'My draft' } });
  fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'Project metadata changed.' }, 409));
  fireEvent.click(screen.getByRole('button', { name: 'Save metadata' }));
  await screen.findByText('Project metadata changed.');
  expect(screen.getByDisplayValue('My draft')).toBeTruthy();
  expect((screen.getByRole('button', { name: 'Save metadata' }) as HTMLButtonElement).disabled).toBe(true);
  fetchMock.mockResolvedValueOnce(jsonResponse({ project: { ...detail, designer: 'Another editor', metadataVersion: 'snapshot-2' } }));
  fireEvent.click(screen.getByRole('button', { name: 'Discard draft and reload metadata' }));
  expect(await screen.findByDisplayValue('Another editor')).toBeTruthy();
  fireEvent.change(screen.getByLabelText('License'), { target: { value: '' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save metadata' }));
  await screen.findByText('Project metadata saved.');
  const writes = fetchMock.mock.calls.filter(([, init]) => init?.method === 'PATCH');
  expect(writes).toHaveLength(2);
  expect(JSON.parse(String(writes[1][1]?.body))).toEqual({ metadataVersion: 'snapshot-2', license: null });
});

it('does not expose operator actions to household members', async () => {
  await signIn('requester', { storageKind: 'managed' });
  expect(screen.queryByRole('button', { name: '↻ Rescan library' })).toBeNull();
  await openDesk();
  expect(screen.queryByRole('tab', { name: 'Manage' })).toBeNull();
  expect(screen.queryByRole('tab', { name: 'Workspace' })).toBeNull();
  expect(screen.queryByRole('textbox', { name: 'Designer' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Add or manage files' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Set project boundary' })).toBeNull();
});

it.each([false, true])('hides boundary actions for managed projects with isBoundary=%s while keeping metadata editing', async (isBoundary) => {
  const { calls } = await signIn('operator', { storageKind: 'managed', isBoundary });
  await openDesk();
  expect(screen.queryByRole('textbox', { name: 'Designer' })).toBeNull();
  expect(calls.some(({ path }) => path.endsWith('/source-discovery'))).toBe(false);
  projectTab('Manage');
  expect(screen.getByRole('textbox', { name: 'Designer' })).toBeTruthy();
  expect(screen.getByRole('heading', { name: 'Source links' })).toBeTruthy();
  expect(screen.getByRole('heading', { name: 'Print options' })).toBeTruthy();
  expect(calls.some(({ path, init }) => path.endsWith('/source-discovery') && !init?.method)).toBe(true);
  expect(screen.getByRole('tab', { name: 'Workspace' })).toBeTruthy();
  expect(calls.some(({ path }) => path.endsWith('/edits'))).toBe(false);
  expect(screen.queryByRole('button', { name: 'Set project boundary' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Remove boundary override' })).toBeNull();
  expect(calls.some(({ path }) => path === '/api/catalog/boundaries')).toBe(false);
});

it('does not expose legacy boundary controls even if an outdated detail response reports legacy storage', async () => {
  await signIn('operator', { storageKind: 'legacy', isBoundary: true });
  await manageDesk();
  expect(screen.queryByRole('tab', { name: 'Workspace' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Add or manage files' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Remove boundary override' })).toBeNull();
});

it('keeps both selections when the editor gets a stale file list after a metadata refresh', async () => {
  const { calls, fetchMock } = await signIn('operator', { storageKind: 'managed' });
  await manageDesk();
  fireEvent.change(screen.getByLabelText('Designer'), { target: { value: 'New designer' } });
  const variant = { ...detail.files[0], id: 'variant', versionId: 'saved', name: 'variant.stl' };
  const other = { ...variant, id: 'other', versionId: 'new', name: 'another.stl' };
  const response = (files: typeof detail.files) => jsonResponse({ project: {
    ...detail, storageKind: 'managed', files: [...detail.files, ...files],
  } });
  let finish!: (value: Response) => void;
  const delayed = new Promise<Response>(resolve => { finish = resolve; });
  const edit = { id: 'edit', name: 'tray.stl', publishedName: variant.name, sizeBytes: 200,
    publishedAt: '2026-01-11T10:00:00Z', assetId: variant.id, downloadUrl: '/download' };
  const fallback = fetchMock.getMockImplementation()!;
  let reads = 0;
  fetchMock.mockImplementation(async (url, init) => {
    if (String(url).endsWith('/edits')) return jsonResponse({ revision: 2, edits: [edit] });
    if (url === '/api/catalog/projects/desk-organizer' && init?.method !== 'PATCH') {
      return ++reads === 1 ? delayed : response([variant, other]);
    }
    return fallback(url, init);
  });
  projectTab('Workspace');
  await waitFor(() => expect(fetchMock.mock.calls.at(-1)?.[0]).toBe('/api/catalog/projects/desk-organizer'));
  projectTab('Manage');
  fireEvent.click(screen.getByRole('button', { name: 'Save metadata' }));
  await screen.findByText('Project metadata saved.');
  chooseFiles();
  fireEvent.click(screen.getByRole('checkbox', { name: /part-2\.stl.*Small/i }));
  fireEvent.click(screen.getByRole('checkbox', { name: /another\.stl/ }));
  await act(async () => finish(response([variant])));
  fireEvent.click(screen.getByRole('button', { name: 'Submit print request' }));
  expect((await screen.findByRole('link', { name: 'Track this print' })).getAttribute('href')).toBe('/queue#request-request-1');
  const submit = calls.find(({ path, init }) => path === '/api/requests' && init?.method === 'POST');
  expect(JSON.parse(String(submit?.init?.body)).selected).toEqual([
    { assetId: 'asset-2', versionId: 'version-2' }, { assetId: 'other', versionId: 'new' },
  ]);
});

it('targets the active paint slot with stock or special colors and can clear the whole model', () => {
  const change = vi.fn();
  const file = { ...detail.files[0], fileType: 'mesh' as const };
  const stock = { id: 'stock', version: 'v2', color: 'Ocean', material: 'PLA', hex: '#1177DD', available: true };
  const target = { assetId: file.id, versionId: file.versionId, slot: 1 };
  render(<ModelPalette file={file} palette={[{ label: 'Body', hex: '#000000' }, { label: 'Letters', hex: '#CC0000' }]}
    hexes={['#FFFFFF', '#CC0000']} state={{ edits: [{ choice: { ...target, slot: 0, kind: 'custom', hex: '#FFFFFF' },
      description: 'Special request #FFFFFF', label: 'Body', hex: '#FFFFFF' }], change, busy: false,
    swatches: [stock, { ...stock, id: 'empty', color: 'Unavailable', available: false }] }} />);
  fireEvent.click(screen.getByRole('button', { name: 'Letters' }));
  expect(screen.queryByRole('button', { name: /Unavailable/ })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'PLA · Ocean' }));
  expect(change).toHaveBeenLastCalledWith(file.versionId, 1, expect.objectContaining({
    choice: { ...target, kind: 'swatch', swatchId: stock.id, swatchVersion: stock.version },
  }));
  fireEvent.change(screen.getByLabelText('Custom color for Letters'), { target: { value: '#0011aa' } });
  expect(change).toHaveBeenLastCalledWith(file.versionId, 1, expect.objectContaining({
    choice: { ...target, kind: 'custom', hex: '#0011AA' }, description: 'Special request #0011AA',
  }));
  fireEvent.click(screen.getByRole('button', { name: 'Reset colors' }));
  expect(change).toHaveBeenLastCalledWith(file.versionId);
});

it('requires explicit file-version selection and submits a bounded print request', async () => {
  const { calls } = await signIn('requester');
  await openDesk();
  chooseFiles();
  fireEvent.click(screen.getByRole('checkbox', { name: /part-2\.stl.*Small/i }));
  fireEvent.change(screen.getByLabelText('Quantity'), { target: { value: '3' } });
  fireEvent.click(await screen.findByLabelText('PETG · Sage'));
  fireEvent.click(screen.getByRole('button', { name: 'Submit print request' }));
  expect((await screen.findByRole('link', { name: 'Track this print' })).getAttribute('href')).toBe('/requests#request-request-1');
  expect(screen.getByRole('status').textContent).toContain('3 copies · Parts/part-2.stl · Material: PETG · Sage');
  const submit = calls.find(({ path, init }) => path === '/api/requests' && init?.method === 'POST');
  expect(JSON.parse(String(submit?.init?.body))).toEqual({
    projectId: 'desk-organizer',
    submissionKey: expect.any(String),
    selected: [{ assetId: 'asset-2', versionId: 'version-2' }],
    quantity: 3,
    preference: { kind: 'swatch', swatchId: 'sage', swatchVersion: 'sage-v1' },
  });
});

it('refreshes a rejected version without silently selecting the replacement or losing notes', async () => {
  const { fetchMock, calls } = await signIn();
  await openDesk();
  chooseFiles();
  const file = () => screen.getByRole('checkbox', { name: /part-2\.stl/ });
  const submit = screen.getByRole('button', { name: 'Submit print request' });
  fireEvent.click(file());
  fireEvent.change(screen.getByLabelText('Notes'), { target: { value: 'For my desk' } });
  const fallback = fetchMock.getMockImplementation()!;
  fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'Version unavailable', code: 'file_unavailable' }, 410))
    .mockImplementation(async (url, init) => {
      if (url === `/api/catalog/projects/${project.id}`) return jsonResponse({ project: { ...detail,
        files: detail.files.map(f => f.id === 'asset-2' ? { ...f, versionId: 'version-new' } : f) } });
      return fallback(url, init);
    });
  fireEvent.click(submit);
  await screen.findByText(/A selected file changed/);
  expect(submit).toHaveProperty('disabled', true);
  expect(file()).toHaveProperty('checked', false);
  expect(screen.getByLabelText('Notes')).toHaveProperty('value', 'For my desk');
  fireEvent.click(file());
  fireEvent.click(submit);
  await screen.findByRole('link', { name: 'Track this print' });
  const last = calls.find(c => c.path === '/api/requests');
  expect(JSON.parse(String(last?.init?.body)).selected).toEqual([{ assetId: 'asset-2', versionId: 'version-new' }]);
});

it('lets a requester customize a painted model without exposing its source or changing the other colors', async () => {
  const { calls, fetchMock } = await signIn('requester', { restricted: true });
  const fallback = fetchMock.getMockImplementation()!;
  const files = detail.files.slice(0, 2).map((f, i) => ({ ...f, name: i ? 'SmallFlower.stl' : 'TallFlowerPainted.3mf',
    extension: i ? '.stl' : '.3mf', printVersion: f.versionId, geometryUrl: null, downloadUrl: null }));
  fetchMock.mockImplementation(async (url, init) => {
    if (url === '/api/catalog/projects/desk-organizer') return jsonResponse({ project: { ...detail, files } });
    if (String(url).includes('/print-preview?')) return jsonResponse({ view: 'front', mask: '', palette: [
      { label: 'Color 1', hex: '#708071', material: 'PETG' }, { label: 'Color 2', hex: '#EF0000', material: 'PLA' },
    ] });
    return fallback(url, init);
  });
  await openDesk();
  projectTab('Request');
  fireEvent.click(screen.getByText('Choose a model'));
  fireEvent.click(screen.getByText('Tall Flower Painted'));
  fireEvent.click(await screen.findByText('Color 1'));
  fireEvent.click(screen.getByText(/Keep original/));
  expect(screen.queryByText(/Use closest available/)).toBeNull();
  fireEvent.click(screen.getByText('Reset colors'));
  fireEvent.click(screen.getByText('Use closest available (1)'));
  expect(screen.queryByRole('button', { name: /Rotate in 3D/ })).toBeNull();
  expect(screen.queryByText('Material and color')).toBeNull();
  expect(screen.queryByRole('group', { name: 'Request summary' })).toBeNull();
  fireEvent.click(screen.getByRole('radio', { name: 'Fine' }));
  const quantity = screen.getByRole('spinbutton', { name: 'Quantity' });
  fireEvent.change(quantity, { target: { value: '1.5' } });
  fireEvent.click(screen.getByRole('button', { name: 'Decrease quantity' }));
  expect(quantity).toHaveProperty('value', '1');
  fireEvent.click(screen.getByRole('button', { name: 'Increase quantity' }));
  fireEvent.click(screen.getByRole('button', { name: /Model Tall Flower Painted/ }));
  fireEvent.keyDown(screen.getByRole('group', { name: 'Print options' }), { key: 'Escape' });
  expect(screen.getByRole('button', { name: /Model Tall Flower Painted/ })).toBe(document.activeElement);
  fireEvent.click(screen.getByRole('button', { name: 'Submit print request' }));
  await screen.findByText('Print request submitted');
  const payload = JSON.parse(String(calls.find(c => c.path === '/api/requests')?.init?.body));
  expect(payload).toMatchObject({ model: { id: 'asset-2', printVersion: 'version-2' }, detail: 'fine', quantity: 2,
    modelColors: [{ slot: 0, kind: 'swatch', swatchId: 'sage', swatchVersion: 'sage-v1' }, { slot: 1, kind: 'original' }] });
  expect(payload).not.toHaveProperty('selected');
});

it('preserves an exact-file draft without submitting it when the operator chooses', async () => {
  const { calls } = await signIn('operator');
  await openDesk();
  fireEvent.change(screen.getByLabelText('3D model'), { target: { value: 'asset-10' } });
  expect(screen.queryByRole('group', { name: 'Request summary' })).toBeNull();
  expect(screen.queryByRole('checkbox', { name: /part-10/ })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Use this part' }));
  expect(document.activeElement?.id).toBe('tab-request');
  const summary = screen.getByRole('group', { name: 'Request summary' });
  expect(screen.getByRole('checkbox', { name: /part-10/ })).toHaveProperty('checked', true);
  expect(summary.textContent).toContain('Parts/part-10.stl');
  expect(summary.textContent).not.toContain('part-2.stl');
  pickPrintOption('Let the operator choose');
  chooseFiles();
  expect(screen.getByRole('checkbox', { name: /part-10/ })).toHaveProperty('checked', true);
  expect(screen.getByRole('button', { name: 'Submit print request' })).toHaveProperty('disabled', false);
  pickPrintOption('Let the operator choose');
  fireEvent.click(screen.getByRole('button', { name: 'Submit print request' }));
  expect((await screen.findByRole('link', { name: 'Track this print' })).getAttribute('href')).toBe('/queue#submission-pending-1');
  expect(calls.some(c => c.path === '/api/requests')).toBe(false);
});

it('keeps the selected swatch visible when collapsing 16 colors and pins it to the submitted version', async () => {
  const { fetchMock, calls } = await signIn();
  const fallback = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (url, init) => {
    if (url === '/api/print-settings') return jsonResponse({ revision: 4, printers: [],
      swatches: Array.from({ length: 16 }, (_, index) => ({ id: `swatch-${index}`, version: `v${index}`,
        color: `Blue ${index}`, hex: '#336699', available: true, material: 'PLA' })) });
    return fallback(url, init);
  });
  await openDesk();
  projectTab('Request');
  const toggle = await screen.findByRole('button', { name: 'Show all 16 colors' });
  const palette = within(screen.getByRole('group', { name: 'Material and color' }));
  expect(palette.getAllByRole('radio')).toHaveLength(2);
  fireEvent.click(toggle);
  fireEvent.click(screen.getByRole('radio', { name: /PLA · Blue 15/ }));
  fireEvent.click(toggle);
  expect(palette.getAllByRole('radio')).toHaveLength(3);
  expect(screen.getByRole('radio', { name: /PLA · Blue 15/ })).toHaveProperty('checked', true);
  expect(screen.getByRole('group', { name: 'Request summary' }).textContent).toContain('PLA · Blue 15');
  fireEvent.click(screen.getByRole('button', { name: 'Submit print request' }));
  await screen.findByRole('link', { name: 'Track this print' });
  const write = calls.find(c => c.path === '/api/fulfillments');
  expect(JSON.parse(String(write?.init?.body)).preference).toEqual({ kind: 'swatch', swatchId: 'swatch-15', swatchVersion: 'v15' });
});

it('pages completed requests without dropping active work or fetching the unbounded list', async () => {
  const { fetchMock } = await signIn('requester');
  const fallback = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (url, init) => {
    if (!String(url).startsWith('/api/requests/mine?')) return fallback(url, init);
    const page = Number(new URL(String(url), 'http://localhost').searchParams.get('page'));
    return jsonResponse({ active: [printRequest], pending: [], history: { total: 21, pageSize: 20, page,
      items: [{ ...printRequest, status: 'completed', id: `finished-${page}` }] } });
  });
  fireEvent.click(screen.getByRole('link', { name: 'Requests' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Next history' }));
  await screen.findByRole('article', { name: /Request finished-2$/ });
  expect(screen.queryByRole('article', { name: /Request finished-1$/ })).toBeNull();
  expect(screen.getByRole('button', { name: 'Cancel request' })).toBeTruthy();
  expect(fetchMock.mock.calls.some(([url]) => url === '/api/requests')).toBe(false);
});

it('opens an owned receipt link even when the finished print is outside the current history page', async () => {
  const { fetchMock } = await signIn('requester');
  const fallback = fetchMock.getMockImplementation()!;
  const id = 'cf48e2ae-f235-4501-8e02-c72b01fbd45c';
  fetchMock.mockImplementation(async (url, init) => {
    if (url === `/api/requests/${id}`) return jsonResponse({ request: { ...printRequestDetail, id, status: 'completed' } });
    return fallback(url, init);
  });
  act(() => {
    window.history.pushState({}, '', `/requests#request-${id}`);
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  const linked = await screen.findByRole('region', { name: 'Linked request' });
  expect(await within(linked).findByText('Completed')).toBeTruthy();
  expect(within(linked).queryByRole('button', { name: 'Cancel request' })).toBeNull();
});

it('shows requester history and permits cancellation before printing', async () => {
  const { calls } = await signIn('requester');
  fireEvent.click(screen.getByRole('link', { name: 'Requests' }));
  expect(await screen.findByRole('heading', { name: 'Your requests' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Files 1' }));
  expect(screen.getByText('Parts/part-2.stl')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Cancel request' }));
  expect(calls.some(({ init }) => init?.method === 'PATCH')).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: 'Confirm cancel' }));
  await waitFor(() => {
    const cancellation = calls.find(({ path, init }) => path === '/api/requests/request-1' && init?.method === 'PATCH');
    expect(JSON.parse(String(cancellation?.init?.body))).toEqual({ action: 'cancel' });
  });
});

  it('lets a restricted requester submit a recommended set without source paths or versions', async () => {
    const { calls } = await signIn('requester', { restricted: true, recommended: true });
    await openDesk();
    projectTab('Request');
    await screen.findByRole('button', { name: 'Model Complete set (recommended)' });
    expect(screen.queryByRole('link', { name: 'Download' })).toBeNull();
    expect(screen.queryByText('Parts/part-2.stl')).toBeNull();
    expect(screen.queryByRole('button', { name: /Copy project path/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /3D/ })).toBeNull();
    expect(screen.queryByRole('combobox', { name: '3D model' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Submit print request' }));
    await screen.findByText('Print request submitted');
    expect(JSON.parse(String(calls.find(c => c.path === '/api/requests' && c.init?.method === 'POST')?.init?.body))).toEqual({
      projectId: project.id, optionId: 'kit', optionVersion: 'kit-v1', quantity: 1, preference: { kind: 'operator' }, submissionKey: expect.any(String),
    });
  });

  it('sends an owned catalog fulfillment when no option has been configured', async () => {
    const { calls, fetchMock } = await signIn('requester', { restricted: true });
    const fallback = fetchMock.getMockImplementation()!;
    let releaseOptions!: () => void;
    const pendingOptions = new Promise<void>(resolve => { releaseOptions = resolve; });
    fetchMock.mockImplementation(async (url, init) => {
      if (url === `/api/projects/${project.id}/print-options`) await pendingOptions;
      return fallback(url, init);
    });
    await openDesk();
    projectTab('Request');
    fireEvent.click(await screen.findByLabelText('Special request'));
    fireEvent.change(screen.getByLabelText('Describe your material or color'), { target: { value: 'Flexible blue' } });
    const submit = screen.getByRole<HTMLButtonElement>('button', { name: 'Submit print request' });
    expect(submit.disabled).toBe(true);
    releaseOptions();
    await waitFor(() => expect(submit.disabled).toBe(false));
    fireEvent.click(submit);
    expect((await screen.findByRole('link', { name: 'Track this print' })).getAttribute('href')).toBe('/requests#submission-pending-1');
    expect(screen.getByRole('status').textContent).toContain('An operator will choose the files and review your print.');
    const fulfillments = calls.filter(c => c.path === '/api/fulfillments' && c.init?.method === 'POST');
    expect(fulfillments).toHaveLength(1);
    expect(JSON.parse(String(fulfillments[0].init?.body))).toEqual({
      projectId: project.id, quantity: 1, preference: { kind: 'special', description: 'Flexible blue' }, submissionKey: expect.any(String),
    });
    expect(calls.some(c => c.path === '/api/requests' && c.init?.method === 'POST')).toBe(false);
  });

it('explains unavailable selected sources without exposing internal reason codes', async () => {
  await signIn('requester', { sourceUnavailable: true });
  fireEvent.click(screen.getByRole('link', { name: 'Requests' }));
  expect(await screen.findByText('The selected source file is no longer available.')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Files 1' }));
  expect(screen.getByText('Exact version unavailable')).toBeTruthy();
  expect(screen.queryByText('asset_missing')).toBeNull();
});

it('loads detail-only request history when its disclosure opens', async () => {
  const { calls } = await signIn('requester');
  fireEvent.click(screen.getByRole('link', { name: 'Requests' }));
  await screen.findByRole('heading', { name: 'Your requests' });
  fireEvent.click(screen.getByRole('button', { name: 'Request history' }));
  expect(await screen.findAllByText('by operator')).toHaveLength(2);
  expect(screen.getByText('Ready for the next batch.')).toBeTruthy();
  expect(screen.getByText('Moved in queue from 2 to 1')).toBeTruthy();
  expect(calls.some(({ path, init }) => path === '/api/requests/request-1' && (init?.method || 'GET') === 'GET')).toBe(true);
});

it('offers a confirmed decline rather than starting an unprintable legacy queue entry', async () => {
  const { calls } = await signIn('operator', { legacyQueue: true });
  fireEvent.click(screen.getByRole('link', { name: 'Queue' }));
  const blocked = within(await screen.findByRole('region', {name: 'Queue order'}));
  expect(blocked.queryByRole('button', {name: 'Mark printing'})).toBeNull();
  fireEvent.click(blocked.getByRole('button', {name: 'Decline'}));
  fireEvent.click(blocked.getByRole('button', {name: 'Confirm decline'}));
  await waitFor(() => expect(calls.find(c => c.path === '/api/requests/queue-1' && c.init?.method === 'PATCH')?.init?.body).toBe(JSON.stringify({action: 'decline', expectedRevision: 4})));
});

it('preserves an unsaved queue draft until it is saved', async () => {
  const api = mockApi('operator');
  render(<App />);
  await screen.findByRole('heading', { name: 'Welcome to the pantry' });
  fireEvent.change(screen.getByLabelText('Username'), { target: { value: 'maker' } });
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'pantry-pass' } });
  fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
  await screen.findByRole('heading', { name: 'Browse projects' });
  fireEvent.click(screen.getByRole('link', { name: 'Queue' }));
  await screen.findByRole('heading', { name: 'Print queue' });
  fireEvent.click(screen.getByRole('button', { name: 'Move Reading Lamp queue-2 earlier' }));
  expect(screen.getByRole('button', { name: 'Choose next' })).toHaveProperty('disabled', true);
  expect(await screen.findByText('Save or discard the new order to update prints.')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Save queue order' })).toBeTruthy();
  expect(api.calls.some(({ path }) => path === '/api/requests/queue/next')).toBe(false);
  expect(screen.getByRole('button', { name: 'Approve and queue' })).toHaveProperty('disabled', true);
  expect(api.calls.some(({ path, init }) => path === '/api/requests/request-1' && init?.method === 'PATCH')).toBe(false);
});

it('refreshes an operator queue after a stale reorder conflict', async () => {
  const api = mockApi('operator', { queueConflict: true });
  render(<App />);
  await screen.findByRole('heading', { name: 'Welcome to the pantry' });
  fireEvent.change(screen.getByLabelText('Username'), { target: { value: 'maker' } });
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'pantry-pass' } });
  fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
  await screen.findByRole('heading', { name: 'Browse projects' });
  fireEvent.click(screen.getByRole('link', { name: 'Queue' }));
  expect(await screen.findByRole('heading', { name: 'Print queue' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Move Reading Lamp queue-2 earlier' }));
  fireEvent.click(screen.getByRole('button', { name: 'Save queue order' }));
  expect(await screen.findByText('The queue changed elsewhere, so the latest queue has been loaded.')).toBeTruthy();
  const reorder = api.calls.find(({ path, init }) => path === '/api/requests/queue' && init?.method === 'PUT');
  expect(JSON.parse(String(reorder?.init?.body))).toEqual({ orderedIds: ['queue-2', 'queue-1'], expectedRevision: 4 });
});

it('requires explicit review when a recommended set changes during submission', async () => {
  const { fetchMock } = await signIn('requester', { restricted: true, recommended: true });
  await openDesk();
  projectTab('Request');
  await screen.findByRole('button', { name: 'Model Complete set (recommended)' });
  fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'Print option changed' }, 409))
    .mockResolvedValueOnce(jsonResponse({ revision: 5, items: [
      { id: 'kit', version: 'kit-v2', name: 'Revised set', isDefault: true, available: true, selected: [] },
    ] }));
  const submit = screen.getByRole('button', { name: 'Submit print request' });
  fireEvent.click(submit);
  fireEvent.click(await screen.findByRole('button', { name: 'Model Review and choose again' }));
  const revised = await screen.findByRole('button', { name: 'Revised set (recommended)' });
  expect(submit.hasAttribute('disabled')).toBe(true);
  fireEvent.click(revised);
  fireEvent.click(submit);
  await screen.findByText('Print request submitted');
  const writes = fetchMock.mock.calls.filter(([path]) => path === '/api/requests');
  expect(writes.map(([, init]) => JSON.parse(String(init?.body)).optionVersion)).toEqual(['kit-v1', 'kit-v2']);
});

it('keeps the direct print key after an uncertain response and starts a new intent after success', async () => {
  const { fetchMock } = await signIn('requester', { recommended: true });
  await openDesk();
  projectTab('Request');
  await screen.findByRole('button', { name: 'Model Complete set (recommended)' });
  const submit = () => fireEvent.click(screen.getByRole('button', { name: 'Submit print request' }));
  const keys = () => fetchMock.mock.calls.filter(([url]) => url === '/api/requests')
    .map(([, init]) => JSON.parse(String(init?.body)).submissionKey);
  fetchMock.mockRejectedValueOnce(new Error('Lost response'));
  submit();
  await screen.findByText(/Lost response/);
  submit();
  await screen.findByText('Print request submitted');
  expect(keys()).toEqual([expect.any(String), keys()[0]]);
  fireEvent.click(screen.getByRole('button', { name: 'Request another print' }));
  submit();
  await waitFor(() => expect(keys()).toHaveLength(3));
  expect(keys()[2]).not.toBe(keys()[0]);
});

it('discards confirmation and notes if a refresh replaces the running attempt', async () => {
  const { fetchMock, calls } = await signIn('operator');
  const fallback = fetchMock.getMockImplementation()!;
  let revision = 4;
  fetchMock.mockImplementation(async (url, init) => {
    if (url === '/api/requests/work') return jsonResponse({ requests: [
      { ...printRequest, status: 'printing', activeAttemptId: `attempt-${revision}` },
    ], pending: [], selectedNextId: null, settings: { revision, printers: [], swatches: [] } });
    return fallback(url, init);
  });
  fireEvent.click(screen.getByRole('link', { name: 'Queue' }));
  fireEvent.change(await screen.findByLabelText('Operator note'), { target: { value: 'First attempt' } });
  fireEvent.click(screen.getByRole('button', { name: 'Mark completed' }));
  expect(screen.getByRole('button', { name: 'Confirm complete' })).toBeTruthy();
  revision++;
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
  await screen.findByRole('button', { name: 'Mark completed' });
  expect(screen.queryByRole('button', { name: 'Confirm complete' })).toBeNull();
  expect((screen.getByLabelText('Operator note') as HTMLInputElement).value).toBe('');
  expect(calls.some(c => c.init?.method === 'PATCH')).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: 'Mark completed' }));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm complete' }));
  const patch = calls.find(c => c.init?.method === 'PATCH');
  expect(JSON.parse(String(patch?.init?.body))).toEqual({ action: 'complete', expectedRevision: 5, attemptId: 'attempt-5' });
});

it.each(['filters', 'page'])('starts with a clean catalog when switching accounts after changing %s', async mode => {
  const { calls, fetchMock } = await signIn('operator');
  await galleryLink('Desk Organizer');
  if (mode === 'filters') {
    fireEvent.change(screen.getByLabelText('Filter by category'), { target: { value: 'Home' } });
    fireEvent.change(screen.getByLabelText('Filter by file type'), { target: { value: 'mesh' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Search projects' }), { target: { value: 'basket' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    await galleryLink('Search result');
  } else {
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await galleryLink('Reading Lamp');
  }
  fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
  await screen.findByRole('heading', { name: 'Welcome to the pantry' });
  calls.length = 0;
  fetchMock.mockResolvedValueOnce(jsonResponse({ user: { id: 'u-2', username: 'member', role: 'requester' } }));
  fireEvent.change(screen.getByLabelText('Username'), { target: { value: 'member' } });
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'test passphrase' } });
  fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
  await galleryLink('Desk Organizer');
  expect(calls.find(c => c.path.startsWith('/api/catalog/projects?'))?.path).toBe('/api/catalog/projects?q=&page=1&pageSize=12');
  expect((screen.getByRole('textbox', { name: 'Search projects' }) as HTMLInputElement).value).toBe('');
  expect(screen.queryByRole('link', { name: /Open Reading Lamp/ })).toBeNull();
});

it('logs out through the household session endpoint', async () => {
  const { calls } = await signIn();
  fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
  expect(await screen.findByRole('heading', { name: 'Welcome to the pantry' })).toBeTruthy();
  expect(calls.some(({ path, init }) => path === '/api/auth/logout' && init?.method === 'POST')).toBe(true);
});

it('shows an explicit unavailable state when the catalog service is offline', async () => {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const path = String(input);
    if (path === '/api/auth/me') return jsonResponse({ message: 'Sign in required' }, 401);
    if (path === '/api/auth/login') return jsonResponse({ user: { id: 'u-1', username: 'maker', role: 'requester' } });
    throw new Error('network offline');
  });
  vi.stubGlobal('fetch', fetchMock);
  render(<App />);
  await screen.findByRole('heading', { name: 'Welcome to the pantry' });
  fireEvent.change(screen.getByLabelText('Username'), { target: { value: 'maker' } });
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'pantry-pass' } });
  fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
  expect(await screen.findByRole('heading', { name: 'We couldn’t reach the library' })).toBeTruthy();
  expect(screen.getByText('Catalog service unavailable.')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
});
