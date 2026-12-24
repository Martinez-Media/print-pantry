import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { CatalogFile, ProjectWorkspaceStatus } from '@print-pantry/contracts';
import { ProjectWorkspace } from './ProjectWorkspace.js';

const source: CatalogFile = {
  id: 'file', name: 'Test part.3mf', versionId: 'version', relativePath: 'models/Test part.3mf',
  variant: null, fileType: 'mesh', extension: '.3mf', size: 134, available: true, clientPath: '/managed/Test part.3mf',
  downloadUrl: '/api/catalog/assets/file/download?versionId=version', previewUrl: null,
};
const folder = { id: 'folder', owner: true, clientPath: '/Volumes/Test Work/project', files: [], checkedAt: null, error: null };
function setup(initial: ProjectWorkspaceStatus, file = source) {
  const state = structuredClone(initial);
  const fetch = vi.fn(async (path: string, init: RequestInit) => {
    if (init.method === 'POST') {
      expect(new Headers(init.headers).get('X-Expected-Operator')).toBe('operator');
      if (path.endsWith('/enable')) state.folder = structuredClone(folder);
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
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('opts in explicitly, pins the source version and keeps a selectable Mac path when clipboard access fails', async () => {
  const { fetch, onEditsChanged } = setup({ configured: true, revision: 5, folder: null });
  const enable = await screen.findByRole('button', { name: 'Enable working folder' });
  expect(fetch.mock.calls.every(([, init]) => !init.method)).toBe(true);
  fireEvent.click(enable);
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
