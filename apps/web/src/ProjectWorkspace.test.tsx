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
  clientPath: '/Volumes/Test Work/project', files: [], checkedAt: null, error: null };
function setup(initial: ProjectWorkspaceStatus, file = source) {
  const state = structuredClone(initial);
  const fetch = vi.fn(async (path: string, init: RequestInit) => {
    if (init.method === 'POST') {
      expect(new Headers(init.headers).get('X-Expected-Operator')).toBe('operator');
      if (path.endsWith('/enable')) {
        state.folder = structuredClone(folder);
        state.copied = 1;
      }
      if (path.endsWith('/copy')) state.folder!.files.push({ name: file.name, pending: false, error: null,
        clientPath: `${folder.clientPath}/${file.name}` });
      if (path.endsWith('/refresh')) state.revision++;
    }
    return Response.json(state);
  });
  vi.stubGlobal('fetch', fetch);
  const onEditsChanged = vi.fn();
  render(<ProjectWorkspace project={{ id: '123', files: [file] }} operatorId="operator" revision={5} onEditsChanged={onEditsChanged} />);
  return { fetch, onEditsChanged };
}
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); });

it('defers a new draft until the editor is idle, preserves the selected file and stops polling on unmount', async () => {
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
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(onEditsChanged).toHaveBeenCalledTimes(2);
  view.rerender(editor(false, 6));
  await act(() => vi.advanceTimersByTimeAsync(15_000));
  expect(onEditsChanged).toHaveBeenCalledTimes(2);
  expect(screen.getByDisplayValue('extra.stl')).toBeTruthy();
  view.unmount();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(fetch).toHaveBeenCalledTimes(3);
});

it('opts in explicitly, pins the source version and keeps a selectable Mac path when clipboard access fails', async () => {
  const { fetch, onEditsChanged } = setup({ configured: true, revision: 5, folder: null });
  const enable = await screen.findByRole('button', { name: 'Create workspace' });
  expect(fetch.mock.calls.every(([, init]) => !init.method)).toBe(true);
  fireEvent.change(screen.getByLabelText('Files to copy'), { target: { value: 'empty' } });
  fireEvent.click(enable);
  expect(JSON.parse(fetch.mock.calls.find(([path]) => path.endsWith('/enable'))![1].body as string))
    .toEqual({ layout: 'flat', expectedRevision: 5 });
  fireEvent.click(await screen.findByRole('button', { name: 'Copy to folder' }));
  const copy = await screen.findByRole('button', { name: 'Copy Test part.3mf path' });
  expect(JSON.parse(fetch.mock.calls.find(([path]) => path.endsWith('/copy'))![1].body as string))
    .toEqual({ folderId: 'folder', assetId: 'file', versionId: 'version', expectedRevision: 5 });
  fireEvent.click(copy);
  await screen.findByText(/Select the path/);
  expect(screen.getByDisplayValue('/Volumes/Test Work/project/Test part.3mf')).toBeTruthy();
  expect(screen.queryByDisplayValue(source.clientPath!)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Check folder now' }));
  await waitFor(() => expect(onEditsChanged).toHaveBeenCalledTimes(1));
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
  expect(screen.queryByRole('button', { name: 'Check folder now' })).toBeNull();
  expect(screen.queryByDisplayValue(folder.clientPath)).toBeNull();
});

it('clears paths and notifies the editor when polling detects a changed account', async () => {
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
  await act(() => vi.advanceTimersByTimeAsync(15_000));
  expect(new Headers(fetch.mock.calls[1][1]?.headers).get('X-Expected-Operator')).toBe('op');
  expect(screen.queryByDisplayValue(folder.clientPath)).toBeNull();
  expect(onAccessLost).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(fetch).toHaveBeenCalledTimes(2);
});
