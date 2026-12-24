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
