import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { CatalogFile, ProjectWorkspaceStatus } from '@print-pantry/contracts';
import { ProjectWorkspace } from './ProjectWorkspace.js';
import { WorkspaceMountSettings } from './WorkspaceMount.js';

const source: CatalogFile = {
  id: 'file', name: 'Test part.3mf', versionId: 'version', relativePath: 'models/Test part.3mf',
  variant: null, fileType: 'mesh', extension: '.3mf', size: 134, available: true, clientPath: '/managed/Test part.3mf',
  downloadUrl: '/api/catalog/assets/file/download?versionId=version', previewUrl: null,
};
const folder = { id: 'folder', owner: true, layout: 'flat' as const, relativePath: 'project',
  clientPath: '/Volumes/Test Work/project', files: [], checkedAt: null, reviewId: null, error: null };
function setup(initial: ProjectWorkspaceStatus, file = source) {
  const state = structuredClone(initial);
  const fetch = vi.fn(async (path: string, init: RequestInit) => {
    if (init.method === 'POST') {
      expect(new Headers(init.headers).get('X-Expected-Operator')).toBe('operator');
      if (path.endsWith('/enable')) {
        state.folder = structuredClone(folder);
        state.copied = 1;
      }
      if (path.endsWith('/copy')) state.folder!.files.push({ name: file.name, path: file.name, change: null, error: null,
        clientPath: `${folder.clientPath}/${file.name}` });
      if (path.endsWith('/refresh')) {
        state.folder!.reviewId = 'review';
        state.folder!.files[0].change = 'modified';
      }
      if (path.endsWith('/save')) state.revision++;
    }
    return Response.json(state);
  });
  vi.stubGlobal('fetch', fetch);
  const onEditsChanged = vi.fn();
  render(<ProjectWorkspace project={{ id: '123', files: [file] }} operatorId="operator" revision={5} onEditsChanged={onEditsChanged} />);
  return { fetch, onEditsChanged };
}
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); });

it('reads status once without polling and defers a newer revision until the editor is idle', async () => {
  vi.useFakeTimers();
  const fetch = vi.fn(async () => Response.json({ configured: true, folder, revision: 6 }));
  vi.stubGlobal('fetch', fetch);
  const project = { id: '123', files: [source, { ...source, id: 'extra', name: 'extra.stl', relativePath: 'extra.stl' }] };
  const onEditsChanged = vi.fn();
  const editor = (busy: boolean, revision = 5) => <ProjectWorkspace project={project} operatorId="op" revision={revision} editorBusy={busy}
    onEditsChanged={onEditsChanged} />;
  const view = render(editor(true));
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(onEditsChanged).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText('Files to copy'), { target: { value: 'extra' } });
  view.rerender(editor(false));
  expect(onEditsChanged).toHaveBeenCalledTimes(1);
  view.rerender(editor(true));
  view.rerender(editor(false));
  expect(onEditsChanged).toHaveBeenCalledTimes(1);
  await act(() => vi.advanceTimersByTimeAsync(15_000));
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(onEditsChanged).toHaveBeenCalledTimes(1);
  view.rerender(editor(false, 6));
  await act(() => vi.advanceTimersByTimeAsync(15_000));
  expect(onEditsChanged).toHaveBeenCalledTimes(1);
  expect(screen.getByDisplayValue('extra.stl')).toBeTruthy();
  view.unmount();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('opts in explicitly, pins the source version and keeps a selectable Mac path when clipboard access fails', async () => {
  const { fetch, onEditsChanged } = setup({ configured: true, revision: 5, folder: null });
  const enable = await screen.findByRole('button', { name: 'Create workspace' });
  expect(fetch.mock.calls.every(([, init]) => !init.method)).toBe(true);
  fireEvent.change(screen.getByLabelText('Files to copy'), { target: { value: 'empty' } });
  fireEvent.click(enable);
  expect(JSON.parse(fetch.mock.calls.find(([path]) => path.endsWith('/enable'))![1].body as string))
    .toEqual({ layout: 'tree', expectedRevision: 5 });
  fireEvent.click(await screen.findByRole('button', { name: 'Copy to folder' }));
  const copy = await screen.findByRole('button', { name: 'Copy Test part.3mf path' });
  expect(JSON.parse(fetch.mock.calls.find(([path]) => path.endsWith('/copy'))![1].body as string))
    .toEqual({ folderId: 'folder', assetId: 'file', versionId: 'version', expectedRevision: 5 });
  fireEvent.click(copy);
  await screen.findByText(/Select the path/);
  expect(screen.getByDisplayValue('/Volumes/Test Work/project/Test part.3mf')).toBeTruthy();
  expect(screen.queryByDisplayValue(source.clientPath!)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Refresh changes' }));
  const change = await screen.findByRole('checkbox', { name: 'modified Test part.3mf' });
  expect(onEditsChanged).not.toHaveBeenCalled();
  expect(screen.getByText('Save selected as draft (0)').matches(':disabled')).toBe(true);
  fireEvent.click(change);
  fireEvent.click(screen.getByText('Save selected as draft (1)'));
  await waitFor(() => expect(onEditsChanged).toHaveBeenCalledTimes(1));
  expect(JSON.parse(fetch.mock.calls.find(([path]) => path.endsWith('/save'))![1].body as string))
    .toEqual({ folderId: 'folder', reviewId: 'review', names: [source.name], expectedRevision: 5 });
});

it('defaults to all editable files without counting the root manifest or hiding a nested project.json', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json({ configured: true, revision: 0, folder: null }))
    .mockResolvedValueOnce(Response.json({ configured: true, revision: 0, folder }));
  vi.stubGlobal('fetch', fetch);
  const manifest: CatalogFile = { ...source, id: 'manifest', name: 'Recovery', relativePath: 'project.json',
    extension: '.json', fileType: 'document', size: 100 * 1024 ** 2 };
  const nested = { ...manifest, id: 'nested', versionId: 'v2', name: 'project.json', relativePath: 'docs/project.json', size: 20 };
  render(<ProjectWorkspace project={{ id: '123', files: [manifest, source, nested] }} revision={0} operatorId="operator" onEditsChanged={vi.fn()} />);
  await screen.findByDisplayValue('All project files (2)');
  expect(screen.queryByRole('option', { name: 'project.json' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Create workspace' }));
  await screen.findByText('Workspace created.');
  expect(JSON.parse(String(fetch.mock.calls[1][1]?.body)).sources).toEqual([
    { assetId: source.id, versionId: source.versionId }, { assetId: nested.id, versionId: nested.versionId },
  ]);
});

it('starts large projects with no selection and copies only chosen dependencies', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json({ configured: true, revision: 0, folder: null }))
    .mockResolvedValueOnce(Response.json({ configured: true, revision: 0, folder }));
  vi.stubGlobal('fetch', fetch);
  const files: CatalogFile[] = [{ ...source, size: 120 * 1024 ** 2 },
    { ...source, id: 'script', relativePath: 'lib/build.py', name: 'build.py', fileType: 'other', versionId: 'v2' }];
  render(<ProjectWorkspace project={{ id: '123', files }} revision={0} operatorId="operator" onEditsChanged={vi.fn()} />);
  const create = await screen.findByRole('button', { name: 'Create workspace' });
  expect(create.matches(':disabled')).toBe(true);
  fireEvent.click(screen.getByRole('checkbox', { name: /lib\/build.py/ }));
  fireEvent.click(create);
  await screen.findByText('Workspace created.');
  expect(JSON.parse(String(fetch.mock.calls[1][1]?.body))).toEqual({ layout: 'tree', expectedRevision: 0,
    sources: [{ assetId: 'script', versionId: 'v2' }] });
});

it('uses only this browser’s operator-specific mount for displayed paths and supports resetting the override', async () => {
  const settings = (operatorId: string) => render(<WorkspaceMountSettings operatorId={operatorId} />);
  const input = () => screen.getByLabelText('Workspace mount path') as HTMLInputElement;
  const save = (path: string) => {
    fireEvent.change(input(), { target: { value: path } });
    fireEvent.click(screen.getByText('Save path'));
  };
  settings('operator');
  save('/Volumes/../bad');
  expect(screen.getByRole('alert').textContent).toContain('absolute');
  save('/mnt/My Workspace/');
  cleanup();
  settings('other');
  expect(input().value).toBe('');
  cleanup();
  const { fetch } = setup({ configured: true, revision: 5, folder });
  fireEvent.click(await screen.findByRole('button', { name: 'Copy to folder' }));
  await screen.findByDisplayValue('/mnt/My Workspace/project/Test part.3mf');
  expect(JSON.stringify(fetch.mock.calls)).not.toContain('My Workspace');
  cleanup();
  settings('operator');
  save('');
  cleanup();
  setup({ configured: true, revision: 5, folder });
  await screen.findByDisplayValue(folder.clientPath);
});

it('offers a versioned same-origin download without a mount and never links to an untrusted URL', async () => {
  const state = { configured: true, revision: 5, folder: { ...folder, clientPath: null } };
  setup(state);
  const download = await screen.findByRole('link', { name: 'Download original' });
  expect(download.getAttribute('href')).toBe(source.downloadUrl);
  expect(download.hasAttribute('download')).toBe(true);
  expect(screen.queryByRole('button', { name: 'Copy to folder' })).toBeNull();
  cleanup();
  setup(state, { ...source, downloadUrl: '//external.invalid/model.3mf' });
  await screen.findByText(/No Mac mount/);
  expect(screen.queryByRole('link')).toBeNull();
});

it('reports scan failures without exposing stale paths or allowing another operator to ingest', async () => {
  setup({ configured: true, revision: 5, folder: { ...folder, owner: false, error: 'Restore the mount.' } });
  expect((await screen.findByRole('alert')).textContent).toBe('Restore the mount.');
  expect(screen.queryByRole('button', { name: 'Refresh changes' })).toBeNull();
  expect(screen.queryByDisplayValue(folder.clientPath)).toBeNull();
});

it('clears paths and notifies the editor when a refresh detects a changed account', async () => {
  vi.useFakeTimers();
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({ configured: true, folder, revision: 5 }))
    .mockResolvedValueOnce(Response.json({ error: 'Signed-in operator changed.' }, { status: 403 }));
  vi.stubGlobal('fetch', fetch);
  const onAccessLost = vi.fn();
  render(<ProjectWorkspace project={{ id: '123', files: [source] }} operatorId="op" revision={5}
    onEditsChanged={vi.fn()} onAccessLost={onAccessLost} />);
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(screen.getByDisplayValue(folder.clientPath)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Refresh changes' }));
  await act(() => vi.advanceTimersByTimeAsync(15_000));
  expect(new Headers(fetch.mock.calls[1][1]?.headers).get('X-Expected-Operator')).toBe('op');
  expect(screen.queryByDisplayValue(folder.clientPath)).toBeNull();
  expect(onAccessLost).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(fetch).toHaveBeenCalledTimes(2);
});
