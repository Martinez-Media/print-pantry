import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { CatalogProjectDetail, ProjectEdit } from '@print-pantry/contracts';
import { afterEach, expect, it, vi } from 'vitest';
import { ProjectFileEditor } from './ProjectFileEditor.js';
import { ApiError } from './api.js';

const project: CatalogProjectDetail = {
  id: '9007199254740993', name: 'Tray', originalName: 'Tray', englishTitle: null, category: null,
  subcategory: null, description: null, tags: [], previewUrl: null, available: true, assetCount: 0,
  clientPath: null, metadataVersion: '1', designer: null, sourceUrl: null, license: null,
  notes: null, isBoundary: false, files: [],
};
const base = `/api/catalog/projects/${project.id}/edits`;
const draft: ProjectEdit = {
  id: 'draft', name: 'plate.3mf', publishedName: 'plate (edit 2).3mf', sizeBytes: 2048, contentHash: 'hash',
  createdAt: '2026-01-10T10:00:00Z', publishedAt: null, assetId: null, versionId: null, downloadUrl: `${base}/draft/download`,
};
const published = { ...draft, assetId: 'asset', versionId: 'version', publishedAt: '2026-01-11T10:00:00Z',
  downloadUrl: '/api/catalog/assets/asset/download?versionId=version' };
const history = (revision: number, ...edits: ProjectEdit[]) => Response.json({ projectId: project.id, revision, edits });
const button = (name: string) => screen.getByRole('button', { name });
const click = (name: string) => fireEvent.click(button(name));

async function setup(workspace = async () => Response.json({ configured: false, folder: null, revision: 3 })) {
  const request = vi.fn<typeof fetch>().mockResolvedValueOnce(history(3, draft));
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => url.endsWith('/workspace') ? workspace() : request(url, init));
  const onFilesChanged = vi.fn<() => Promise<void>>();
  const editor = (operatorId: string) => <ProjectFileEditor project={project} operatorId={operatorId} onFilesChanged={onFilesChanged} />;
  const view = render(editor('op'));
  click('Add or manage files');
  await screen.findByText('Original: plate.3mf');
  return { request, onFilesChanged, switchOperator: () => view.rerender(editor('other')) };
}

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('refreshes after an automatic save without clearing the chosen upload, and invalidates a stale decision', async () => {
  const folder = { id: 'folder', owner: true, clientPath: '/Volumes/Working/Tray', files: [], error: null, checkedAt: null };
  let finish!: (response: Response) => void;
  const { request } = await setup(() => new Promise<Response>(resolve => { finish = resolve; }));
  const input = screen.getByLabelText<HTMLInputElement>('STL or 3MF file');
  const selected = new File(['model'], 'new.3mf');
  fireEvent.change(input, { target: { files: [selected] } });
  click('Discard');
  expect(button('Confirm discard')).toBeTruthy();
  request.mockResolvedValueOnce(history(4, { ...draft, id: 'auto', name: 'automatic.stl' }, draft));
  await act(async () => finish(Response.json({ configured: true, folder, revision: 4 })));
  await screen.findByText('Original: automatic.stl');
  expect(input.files?.[0]).toBe(selected);
  expect(screen.queryByText('Confirm discard')).toBeNull();
  expect(request.mock.calls.every(([, init]) => !init?.method)).toBe(true);
});

it('keeps the manual editor usable without a configured working folder', async () => {
  const workspace = vi.fn(async () => Response.json({ configured: false, folder: null, revision: 3 }));
  await setup(workspace);
  await waitFor(() => expect(workspace).toHaveBeenCalledTimes(1));
  expect(screen.queryByRole('region', { name: 'Bambu Studio working folder' })).toBeNull();
  expect(screen.getByLabelText('STL or 3MF file').matches(':enabled')).toBe(true);
  expect(button('Publish').matches(':enabled')).toBe(true);
});

it('does not lose a manual upload while a workspace status request returns a newer revision', async () => {
  let workspaceReady!: (response: Response) => void;
  const { request } = await setup(() => new Promise<Response>(resolve => { workspaceReady = resolve; }));
  let uploaded!: (response: Response) => void;
  request.mockReturnValueOnce(new Promise<Response>(resolve => { uploaded = resolve; }));
  fireEvent.change(screen.getByLabelText('STL or 3MF file'), { target: { files: [new File(['model'], 'chosen.stl')] } });
  click('Save private draft');
  const folder = { id: 'folder', owner: true, clientPath: null, files: [], error: null, checkedAt: null };
  await act(async () => workspaceReady(Response.json({ configured: true, folder, revision: 4 })));
  expect(screen.getByText('Original: plate.3mf')).toBeTruthy();
  expect(request).toHaveBeenCalledTimes(2);
  await act(async () => uploaded(history(4, { ...draft, id: 'new', name: 'chosen.stl' }, draft)));
  expect(await screen.findByText('Original: chosen.stl')).toBeTruthy();
  expect(request).toHaveBeenCalledTimes(2);
});

it('requires fresh review after a conflict and distinguishes publication from a failed file refresh', async () => {
  const { request, onFilesChanged } = await setup();
  request.mockResolvedValueOnce(Response.json({ error: 'Revision changed.' }, { status: 409 }))
    .mockResolvedValueOnce(history(5, draft)).mockResolvedValueOnce(history(6, published))
    .mockResolvedValueOnce(history(6, published));
  onFilesChanged.mockRejectedValueOnce(new Error('Catalog offline')).mockResolvedValueOnce(undefined);
  click('Publish');
  expect(screen.getByText(/restore the original import/)).toBeTruthy();
  expect(request).toHaveBeenCalledTimes(1);
  click('Confirm publication');
  expect((await screen.findByRole('alert')).textContent).toContain('Revision changed');
  expect(screen.queryByText('Publish')).toBeNull();
  click('Refresh files');
  await screen.findByText('Publish');
  expect(screen.queryByText('Confirm publication')).toBeNull();
  click('Publish');
  click('Confirm publication');
  expect(await screen.findByText('Published plate (edit 2).3mf.')).toBeTruthy();
  expect(screen.getByRole('alert').textContent).toContain('Catalog offline');
  const writes = request.mock.calls.filter(([url]) => url === `${base}/draft/publish`);
  expect(writes.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([{ expectedRevision: 3 }, { expectedRevision: 5 }]);
  expect(new Headers(writes[1][1]?.headers).get('X-Expected-Operator')).toBe('op');
  expect(screen.getByRole('link').getAttribute('href')).toBe(published.downloadUrl);
  expect(screen.queryByText('Discard')).toBeNull();
  click('Refresh files');
  await waitFor(() => expect(onFilesChanged).toHaveBeenCalledTimes(2));
  expect(screen.queryByRole('alert')).toBeNull();
});

it('hides remaining private drafts when the account expires after publication succeeds', async () => {
  const { request, onFilesChanged } = await setup();
  request.mockResolvedValueOnce(history(4, published, { ...draft, id: 'other', name: 'private.stl' }));
  onFilesChanged.mockRejectedValueOnce(new ApiError('Sign in required', 401));
  click('Publish');
  click('Confirm publication');
  expect((await screen.findByRole('alert')).textContent).toContain('Change saved. Operator access changed.');
  expect(screen.queryByText(/Original:/)).toBeNull();
  expect(screen.queryByRole('link')).toBeNull();
});

it('keeps an uncommitted file selected across an expired session for a manual retry', async () => {
  const { request } = await setup();
  request.mockResolvedValueOnce(Response.json({ error: 'Expired' }, { status: 401 })).mockResolvedValueOnce(history(4, draft));
  fireEvent.change(screen.getByLabelText('STL or 3MF file'), { target: { files: [new File(['model'], 'chosen.stl')] } });
  click('Save private draft');
  await screen.findByText('Sign in again, then retry the selected file.');
  expect(button('Save private draft').matches(':enabled')).toBe(true);
  click('Save private draft');
  await waitFor(() => expect(request).toHaveBeenCalledTimes(3));
  expect(request.mock.calls[1][0]).toEqual(request.mock.calls[2][0]);
});

it('cancels an in-flight upload and clears private state on operator change', async () => {
  const { request, switchOperator, onFilesChanged } = await setup();
  let finish!: (response: Response) => void;
  request.mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve; })).mockResolvedValueOnce(history(4));
  const file = new File(['model'], 'part + 3.3mf');
  fireEvent.change(screen.getByLabelText('STL or 3MF file'), { target: { files: [file] } });
  click('Save private draft');
  const [path, init] = request.mock.calls[1];
  expect(new URL(String(path), location.origin).searchParams.get('name')).toBe(file.name);
  expect(init?.body).toBe(file);
  expect(new Headers(init?.headers).get('X-Expected-Operator')).toBe('op');
  switchOperator();
  expect(init?.signal?.aborted).toBe(true);
  await act(async () => finish(history(5, published)));
  expect(onFilesChanged).not.toHaveBeenCalled();
  click('Add or manage files');
  await waitFor(() => expect(screen.getByLabelText('STL or 3MF file').matches(':enabled')).toBe(true));
  expect(button('Save private draft').matches(':disabled')).toBe(true);
  expect(screen.queryByText(/plate\.3mf/)).toBeNull();
});

it('binds discard to the expected operator and hides private data when the account changed', async () => {
  const { request } = await setup();
  request.mockResolvedValueOnce(Response.json({ error: 'The signed-in operator changed. Reload and retry.' }, { status: 403 }));
  click('Discard');
  click('Confirm discard');
  expect((await screen.findByRole('alert')).textContent).toContain('signed-in operator changed');
  const [url, init] = request.mock.calls[1];
  expect(url).toBe(`${base}/draft/discard`);
  expect(new Headers(init?.headers).get('X-Expected-Operator')).toBe('op');
  expect(screen.queryByText('Original: plate.3mf')).toBeNull();
});
