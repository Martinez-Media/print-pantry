export const managedManifestPath = 'project.json';

// Only the root manifest is system-owned. A nested project.json can be a user dependency.
export function isManagedManifestPath(path: string): boolean {
  return path.normalize('NFC').toLowerCase() === managedManifestPath;
}

export function isReservedProjectPath(path: string): boolean {
  return isManagedManifestPath(path.split('/', 1)[0]);
}

export type ProjectEdit = {
  id: string;
  name: string;
  publishedName: string;
  sizeBytes: number;
  contentHash: string;
  createdAt: string;
  publishedAt: string | null;
  assetId: string | null;
  versionId: string | null;
  downloadUrl: string;
};

export type WorkspaceChange = 'added' | 'modified' | 'removed';

export type ProjectSnapshot = {
  id: string;
  createdAt: string;
  publishedAt: string | null;
  fileCount: number;
  changes: { path: string; change: WorkspaceChange; downloadUrl: string | null }[];
};

export type ProjectEdits = {
  projectId: string;
  revision: number;
  edits: ProjectEdit[];
  snapshots: ProjectSnapshot[];
};

export type ProjectWorkspaceStatus = {
  configured: boolean;
  revision: number;
  copied?: number;
  folder: {
    id: string;
    owner: boolean;
    layout: 'flat' | 'tree';
    relativePath: string | null;
    clientPath: string | null;
    checkedAt: string | null;
    error: string | null;
    reviewId: string | null;
    files: {
      name: string;
      path: string;
      clientPath: string | null;
      change: WorkspaceChange | null;
      error: string | null;
    }[];
  } | null;
};
