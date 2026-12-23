export interface LegacyPartMatch {
  label: string;
  paths: string[];
  status: 'paired' | 'review';
}

export interface LegacyImportEvidence {
  formatIssues?: Array<{ path: string; reason: string }>;
  source: Array<{ path: string; url: string; canonicalUrl: string }>;
  author: Array<{ path: string; name: string }>;
  printGuidance?: Array<{ path: string; text: string }>;
  threeMf: Array<{ path: string; kind: 'model' | 'slicer-project' | 'unknown'; evidence: string }>;
}

export interface LegacyPublicationProject {
  key: string;
  projectId: string;
  managedPath: string;
  sourcePath: string;
  fileCount: number;
  status: 'published' | 'restored';
}

export interface LegacyPublication {
  state: 'publishing' | 'published' | 'publication_failed' | 'rolling_back' | 'rolled_back' | 'rollback_failed';
  projects: LegacyPublicationProject[];
  error: string | null;
}

export interface LegacyPublicationReport {
  projects: Array<LegacyPublicationProject & { verified: boolean; issue: string | null }>;
}
