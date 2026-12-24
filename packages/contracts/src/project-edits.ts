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

export type ProjectEdits = {
  projectId: string;
  revision: number;
  edits: ProjectEdit[];
};

export type ProjectWorkspaceStatus = {
  configured: boolean;
  revision: number;
  folder: {
    id: string;
    owner: boolean;
    clientPath: string | null;
    checkedAt: string | null;
    error: string | null;
    files: {
      name: string;
      clientPath: string | null;
      pending: boolean;
      error: string | null;
    }[];
  } | null;
};
