export const reviewLimits = { projects: 20, files: 250 };

export type ReviewFinding = {
  id: string;
  projectId: string;
  fileId: string | null;
  kind: 'title' | 'english' | 'file' | 'inspect';
  source: 'local' | 'ai';
  before: string;
  after: string | null;
  reason: string;
  evidence: string[];
  state: 'open' | 'applied' | 'dismissed' | 'undone';
};

export interface LibraryReview {
  id: string;
  revision: number;
  createdAt: string;
  projects: { id: string; name: string; files: number }[];
  findings: ReviewFinding[];
  compared: number;
  skipped: number;
  ai: { status: 'pending' | 'ready' | 'failed'; model: string; error: string | null; startedAt: string } | null;
}

export type RecentReviews = { reviews: Pick<LibraryReview, 'id' | 'createdAt' | 'projects'>[] };
