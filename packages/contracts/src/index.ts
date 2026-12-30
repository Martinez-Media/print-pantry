export { comparePaths, decodeWordSeparators, isArchiveOrBackup, isExplicitBackup, isOsMetadata, linkedLayout, matchParts, orderedFiles } from './file-paths.js';
export { reviewLimits, type LibraryReview, type ReviewFinding, type RecentReviews } from './library-review.js';
export type { PrinterStatus, SpoolDetails, AmsSlot, AmsSwatch } from './printer-status.js';
export { managedManifestPath, isManagedManifestPath, isReservedProjectPath, type ProjectEdit, type ProjectEdits,
  type ProjectSnapshot, type ProjectWorkspaceStatus, type WorkspaceChange } from './project-edits.js';

// Nine little-endian float64 coordinates per triangle; X-Mesh-Sampled is 0 or 1.
export const meshMediaType = 'application/vnd.print-pantry.mesh';
// uint32 LE palette JSON length, UTF-8 palette, one slot byte per face, then the usual doubles.
export const colorMeshMediaType = 'application/vnd.print-pantry.mesh-colors';
export const maxModelColors = 64;
export type ModelColor = { label: string; hex: string; filament?: number; material?: string; suggested?: boolean };
export type MeshColors = { palette: ModelColor[]; slots: number[]; approximate?: boolean };
export type ScadValue = string | number | boolean;
export type ScadValues = Record<string, ScadValue>;
export interface ScadField {
  key: string; label: string; group: string; defaultValue: ScadValue;
  min?: number; max?: number; step?: number; maxLength?: number;
  unit?: string; hint?: string;
  options?: { value: ScadValue; label: string }[];
}
export interface ScadPreset { name: string; values: ScadValues; recommended?: boolean }
export type ScadGuidance = Pick<ScadField, 'key' | 'unit' | 'hint'>;

export function scadNumberError(field: ScadField, value: ScadValue): string | undefined {
  const { min, max, step } = field;
  const unit = field.unit ? ` ${field.unit}` : '';
  if (typeof value !== 'number' || !Number.isFinite(value) ||
      (min !== undefined && value < min) || (max !== undefined && value > max)) {
    return min !== undefined && max !== undefined ? `Enter a number from ${min} to ${max}${unit}.` : 'Enter a number.';
  }
  if (step !== undefined) {
    const base = min ?? 0;
    const steps = (value - base) / step;
    const tolerance = Math.min(1e-7, 8 * Number.EPSILON * Math.max(1, Math.abs(steps), Math.abs(base / step)));
    if (!(step > 0) || !Number.isFinite(steps) || Math.abs(steps - Math.round(steps)) > tolerance) {
      return `Use increments of ${step}${unit} starting at ${base}${unit}.`;
    }
  }
}
export interface ScadGenerator {
  id: string; name: string; fields: ScadField[]; presets: ScadPreset[];
  enabled: boolean; exposed: string[]; issue?: string;
}
export interface ScadCatalog { revision: string; sourceRevision?: string; generators: ScadGenerator[] }
export interface ScadInput { generatorId: string; revision: string; values: ScadValues }
export interface ScadPreview {
  id: string; dimensions: number[]; expiresAt: string;
}
export interface ScadSelection { name: string; values: ScadValues }
export const previewColors = ['#86A68D', '#D47A37', '#5175AB', '#C45266', '#D7B747', '#8B6BAA', '#239B9A', '#63646A'];
export type ModelColorChoice = { assetId: string; versionId: string; slot: number } & (
  { kind: 'swatch'; swatchId: string; swatchVersion: string } | { kind: 'custom'; hex: string } | { kind: 'original' }
);
export type RequestedColor = ModelColor & { slot: number; original: string; swatch: PrintSwatch | null; keepOriginal?: boolean };
export const printDetails = ['operator', 'standard', 'fine', 'ultra'] as const;
export type PrintDetail = typeof printDetails[number];
export const detailNames: Record<PrintDetail, string> = {
  operator: 'Best for this model', standard: 'Standard', fine: 'Fine', ultra: 'Ultra-fine',
};
export interface PrintPreparation {
  printer: Printer;
  jobName: string;
  revision: string;
  detail: PrintDetail;
  nozzle: number;
  layerHeight: number;
  warnings: string[];
  files: { assetId: string; name: string; slots: {
    slot: number; label: string; hex: string; needsColor?: boolean; material: string | null; ams: { unit: number; slot: number } | null;
  }[] }[];
  canExport: boolean;
}

export type AiProviderKind = 'openai' | 'copilot';
export type AiModel = { id: string; name: string; vision: boolean | null };
export type AiProviderProfile = {
  id: string; kind: AiProviderKind; name: string; model: string | null;
  hasCredential: boolean; models: AiModel[]; modelsUpdatedAt: string | null;
  allowImages: boolean; supportsImages: boolean; maxInputChars: number; maxOutputTokens: number;
};
export type SiteAiSettings = {
  revision: number; encryptedStorageReady: boolean;
  defaultProviderId: string | null; providers: AiProviderProfile[];
};
export type AiProviderUpdate = Pick<AiProviderProfile, 'kind' | 'name' | 'model' | 'allowImages' | 'supportsImages' | 'maxInputChars' | 'maxOutputTokens'> & { credential?: string };
export const projectIdPattern = '^[1-9][0-9]{0,18}$';
export const maximumProjectId = '9223372036854775807';

export function isProjectId(value: string): boolean {
  return new RegExp(projectIdPattern).test(value) &&
    (value.length < maximumProjectId.length || value <= maximumProjectId);
}

export interface HealthResponse {
  status: 'ok';
}

export interface SourceDiscoveryCandidate {
  id: string;
  source: ImportSource;
  alreadyAssociated: boolean;
  conflicting: boolean;
  evidence: Array<{ relativePath: string | null; url: string; profileId: string | null; hash: string | null; manual?: boolean }>;
}

export interface ProjectSources {
  links: string[];
  preview: SourceDiscoveryPreview | null;
}

export interface SourceDiscoveryPreview {
  id: string;
  projectId: string;
  projectName: string;
  candidates: SourceDiscoveryCandidate[];
  issues: Array<{ relativePath: string | null; message: string }>;
  createdAt: string;
  appliedAt: string | null;
  approvedCandidateIds: string[];
}

export interface LibraryManagementProject {
  id: string;
  name: string;
  storageKind: 'legacy' | 'managed';
  relativePath: string;
  category: string | null;
  available: boolean;
  fileCount: number;
  sizeBytes: string;
  sourceCount: number;
  isBoundary?: boolean;
}

export interface LibraryPlanIssue {
  severity: 'blocker' | 'warning';
  code: string;
  relativePath: string | null;
  message: string;
}

export interface LibraryReorganizationProject extends LibraryManagementProject {
  destinationPath: string;
  metadata: {
    categoryId: string | null;
    description: string | null;
    tags: string[];
    designer: string | null;
    sourceUrl: string | null;
    license: string | null;
    notes: string | null;
  };
  files: Array<{
    id: string;
    versionId: string | null;
    sourcePath: string;
    destinationPath: string;
    contentHash: string | null;
    sizeBytes: string;
  }>;
  directories: string[];
  checkedFiles: number;
  inspectionComplete: boolean;
  issues: LibraryPlanIssue[];
}

export interface LibraryReorganizationPlan {
  id: string;
  createdAt: string;
  kind: 'dry_run';
  fingerprint: string;
  projects: LibraryReorganizationProject[];
  additionalBytes: string;
  availableBytes: string | null;
  issues: LibraryPlanIssue[];
  migration?: LibraryMigrationJob;
}

export type LibraryMigrationProjectStatus = 'pending' | 'copying' | 'copied' | 'activated' | 'restored' | 'canceled';
export interface LibraryMigrationJob {
  id: string;
  planId: string;
  status: 'active' | 'completed' | 'canceled';
  revision: number;
  createdAt: string;
  updatedAt: string;
  projects: Array<{
    projectId: string;
    name: string;
    status: LibraryMigrationProjectStatus;
    legacyPath: string;
    managedPath: string;
    lastError: string | null;
  }>;
}

export interface LibraryManagementResponse {
  items: LibraryManagementProject[];
  total: number;
  page: number;
  pageSize: number;
  summary: { legacy: number; managed: number; missing: number };
  plans: Array<{ id: string; createdAt: string; projectCount: number }>;
}

export type LibraryAdoptionState = 'planning' | 'review' | 'copying' | 'awaiting_activation' | 'activating' |
  'restoring' | 'canceling' | 'paused' | 'completed' | 'partial' | 'canceled' | 'restored';
export type LibraryAdoptionItemStatus = 'pending' | 'ready' | 'blocked' | 'copying' | 'copied' | 'activated' | 'failed' | 'restored' | 'canceled';
export const libraryAdoptionStages = ['copy', 'activate', 'restore', 'cancel'] as const;
export type LibraryAdoptionStage = typeof libraryAdoptionStages[number];
export function isLibraryAdoptionStage(value: string | undefined): value is LibraryAdoptionStage {
  return libraryAdoptionStages.some(stage => stage === value);
}

export type LibraryAdoptionIntent =
  | { action: 'approve_copy'; expectedFingerprint: string; confirmRetainedCopies: true; acknowledgeWarnings: true }
  | { action: 'activate'; expectedFingerprint: string; confirmActivation: true }
  | { action: 'cancel'; confirmCancellation: true }
  | { action: 'restore'; confirmRestoration: true }
  | { action: 'retry'; stage: LibraryAdoptionStage }
  | { action: 'pause' | 'resume' };
export type LibraryAdoptionCommand = LibraryAdoptionIntent & { expectedRevision: number; expectedFingerprint?: string };

export function libraryAdoptionCommand(intent: LibraryAdoptionIntent, expectedRevision: number, fingerprint?: string): LibraryAdoptionCommand {
  // A reviewed fingerprint belongs to the approval, never replace it with a refreshed value.
  return { ...(fingerprint ? { expectedFingerprint: fingerprint } : {}), ...intent, expectedRevision };
}

export interface LibraryAdoptionRun {
  id: string;
  state: LibraryAdoptionState;
  resumeState: LibraryAdoptionState | null;
  revision: number;
  fingerprint: string;
  legacyRoot: string;
  managedRoot: string;
  additionalBytes: string;
  availableBytes: string | null;
  counts: Record<LibraryAdoptionItemStatus, number>;
  total: number;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}
export interface LibraryAdoptionItem {
  projectId: string;
  name: string;
  status: LibraryAdoptionItemStatus;
  planId: string | null;
  migrationId: string | null;
  sizeBytes: string;
  fileCount: number;
  issues: LibraryPlanIssue[];
  lastError: string | null;
}
export interface LibraryAdoptionItems {
  items: LibraryAdoptionItem[];
  nextCursor: string | null;
}

export type { LegacyImportEvidence, LegacyPartMatch, LegacyPublication, LegacyPublicationProject, LegacyPublicationReport } from './library-publication.js';
import type { LegacyImportEvidence, LegacyPartMatch, LegacyPublication } from './library-publication.js';

export interface LegacyImportEntry {
  path: string;
  name: string;
  kind: 'directory' | 'file';
  fileCount: number;
  modelCount: number;
  sizeBytes: number;
  suggested: boolean;
  evidence: string[];
  children: LegacyImportEntry[];
}

export interface LegacyImportProject {
  key: string;
  sourcePath: string;
  name: string;
  englishTitle?: string | null;
  category: string | null;
  status: 'planned' | 'organized';
  linked: boolean;
  directories: string[];
  files: Array<{ id: string; originalPath: string; path: string; size: number; hash: string | null }>;
  warnings: string[];
  blockers: string[];
  partMatches?: LegacyPartMatch[];
  matchesReviewed?: boolean;
  evidence?: LegacyImportEvidence;
}

export interface LegacyImportSession {
  id: string;
  revision: number;
  state: 'selecting' | 'planned' | 'organizing' | 'organized' | 'failed';
  createdAt: string;
  updatedAt: string;
  tree: LegacyImportEntry;
  selectedRoots: string[];
  layout: 'standardize' | 'preserve';
  projects: LegacyImportProject[];
  issues: Array<{ path: string; message: string }>;
  lastError: string | null;
  publication?: LegacyPublication;
  aiProposal?: {
    requestId: string;
    status: 'pending' | 'ready' | 'failed' | 'applied';
    provider: string;
    model: string;
    createdAt: string;
    imageCount: number;
    error: string | null;
    projects: Array<{ key: string; name: string; englishTitle?: string | null; category: string | null; paths: Array<{ id: string; path: string }> }>;
  } | null;
}

export type LegacyImportProgress = Pick<LegacyImportSession, 'id' | 'revision' | 'state' | 'lastError'> & {
  prepared: number;
  total: number;
  publicationState: LegacyPublication['state'] | null;
  published: number;
};

export interface LegacyImportSessions {
  configured: boolean;
  sessions: Array<Pick<LegacyImportSession, 'id' | 'state' | 'updatedAt'> & { projectCount: number }>;
}

export interface ReadinessResponse {
  status: 'ready' | 'unavailable';
}

export type HouseholdRole = 'operator' | 'requester';
export interface HouseholdUser {
  id: string;
  username: string;
  role: HouseholdRole;
}

export interface SessionUser extends HouseholdUser {
  canAccessSourceFiles: boolean;
}

export type AccountAccess = 'requester' | 'trusted' | 'operator';

export interface AccountDirectory {
  users: Array<{ id: string; username: string; access: AccountAccess; disabled: boolean }>;
  pending: Array<{ id: string; username: string; createdAt: string }>;
  invitations: Array<{ id: string; username: string; access: AccountAccess; expiresAt: string }>;
}

export interface CatalogScan {
  state: 'never' | 'running' | 'succeeded' | 'partial' | 'failed' | 'offline';
  lastSuccessfulAt: string | null;
  lastError: string | null;
  lastScan: {
    id: string;
    status: string;
    filesSeen: number;
    hashedFiles: number;
    errorsCount: number;
    startedAt: string;
    finishedAt: string | null;
    message?: string | null;
  } | null;
  errors?: Array<{ relative_path: string | null; code: string; message: string }>;
}

export interface CatalogProjectSummary {
  id: string;
  name: string;
  originalName: string;
  englishTitle: string | null;
  category: string | null;
  subcategory: string | null;
  description: string | null;
  tags: string[];
  previewUrl: string | null;
  available: boolean;
  assetCount: number;
  clientPath: string | null;
}

export interface CatalogFile {
  printVersion?: string;
  id: string;
  versionId: string | null;
  name: string;
  relativePath: string | null;
  variant: string | null;
  fileType: 'mesh' | 'source' | 'image' | 'document' | 'print' | 'other';
  extension: string;
  size: number;
  available: boolean;
  clientPath: string | null;
  downloadUrl: string | null;
  previewUrl: string | null;
  geometryUrl?: string | null;
}

export interface CatalogProjectDetail extends CatalogProjectSummary {
  metadataVersion: string | null;
  designer: string | null;
  sourceUrl: string | null;
  license: string | null;
  notes: string | null;
  isBoundary: boolean;
  files: CatalogFile[];
}

export interface CatalogPage {
  snapshot: string;
  items: CatalogProjectSummary[];
  total: number;
  page: number;
  pageSize: number;
  categories: string[];
  fileTypes: CatalogFile['fileType'][];
}

export type PrintRequestStatus = 'requested' | 'queued' | 'printing' | 'failed' | 'completed' | 'declined' | 'canceled';
export type PrintRequestAction = 'approve' | 'decline' | 'assign' | 'start' | 'fail' | 'retry' | 'complete' | 'cancel';

export interface PrintSwatch {
  id: string;
  material: string;
  color: string;
  hex: string;
  available: boolean;
}

export interface Printer {
  id: string;
  name: string;
  model?: 'x1c' | 'other';
  available: boolean;
}

export interface PrintSettings {
  revision: number;
  swatches: (PrintSwatch & { version: string })[];
  printers: Printer[];
}

export type PrintPreference = { kind: 'operator' } | { kind: 'swatch'; swatchId: string; swatchVersion?: string } |
  { kind: 'special'; description: string };

export interface PrintIntent {
  detail?: PrintDetail;
  quantity: number;
  preference: PrintPreference;
  variantNote?: string | null;
}

export interface PrintAttempt {
  id: string;
  printer: Printer | null;
  status: 'printing' | 'failed' | 'completed';
  startedAt: string;
  endedAt: string | null;
  reason: string | null;
}

export interface PrintRequestSelection {
  assetId: string;
  versionId: string;
  count?: number;
}

export interface PrintOption {
  models?: { id: string; versionId: string }[];
  id: string;
  version: string;
  projectId: string;
  name: string;
  isDefault: boolean;
  variantNote: string | null;
  selected: PrintRequestSelection[];
  available: boolean;
}

export interface SubmitPrintRequest {
  previewId?: string;
  detail?: PrintDetail;
  model?: { id: string; printVersion: string };
  modelColors?: ModelColorChoice[];
  projectId: string;
  submissionKey?: string;
  selected?: PrintRequestSelection[];
  optionId?: string;
  optionVersion?: string;
  preference?: PrintPreference;
  variantNote?: string | null;
  quantity: number;
  material?: string | null;
  color?: string | null;
  notes?: string | null;
}

export interface PrintRequestSummary {
  customization?: ScadSelection;
  detail?: PrintDetail;
  requestedColors?: { label: string; hex: string; special: boolean }[];
  id: string;
  activeAttemptId: string | null;
  projectId: string;
  projectName: string;
  requester: HouseholdUser;
  status: PrintRequestStatus;
  quantity: number;
  material: string | null;
  color: string | null;
  preference?: PrintPreference | null;
  swatch?: PrintSwatch | null;
  variantNote?: string | null;
  optionName?: string | null;
  submissionId?: string | null;
  profileId?: string | null;
  printer?: Printer | null;
  notes: string | null;
  selected: PrintRequestFile[];
  queuePosition: number | null;
  createdAt: string;
  updatedAt: string;
}

export type PrintRequestUnavailableReason =
  'project_missing' | 'asset_missing' | 'version_missing' | 'version_not_current' | 'migration_required' | 'not_printable';

export interface PrintRequestFile extends PrintRequestSelection {
  colors?: RequestedColor[];
  name: string;
  relativePath: string;
  variant: string | null;
  fileType: CatalogFile['fileType'];
  extension: string;
  size: number;
  contentHash: string;
  available: boolean;
  unavailableReason: PrintRequestUnavailableReason | null;
  downloadUrl: string | null;
}

export interface PrintRequestEvent {
  id: string;
  actor: HouseholdUser;
  action: 'submit' | PrintRequestAction | 'reorder' | 'select_next';
  fromStatus: PrintRequestStatus | null;
  toStatus: PrintRequestStatus | null;
  fromPosition: number | null;
  toPosition: number | null;
  note: string | null;
  createdAt: string;
}

export interface PrintRequestDetail extends PrintRequestSummary {
  history: PrintRequestEvent[];
  attempts?: PrintAttempt[];
}

export interface PrintRequestPage {
  items: PrintRequestSummary[];
  page: number;
  pageSize: number;
  total: number;
}

export interface RequesterWork {
  active: PrintRequestSummary[];
  history: PrintRequestPage;
  pending: PendingFulfillment[];
  waiting?: PrintReceipt[];
  closed?: PrintReceipt[];
}

export interface PrintRequestQueue {
  revision: number;
  selectedNextId: string | null;
  items: PrintRequestSummary[];
}

export interface OperatorWork {
  requests: PrintRequestSummary[];
  selectedNextId: string | null;
  pending: PendingFulfillment[];
  settings: PrintSettings;
}

export type ImportStatus = 'submitted' | 'awaiting_files' | 'ready_for_review' |
  'publishing' | 'catalog_pending' | 'imported' | 'declined' | 'canceled';

export type ImportDecision =
  | { action: 'accept'; expectedRevision: number; note?: string }
  | { action: 'decline' | 'cancel'; expectedRevision: number; expectedMembershipVersion: string; note: string };

export interface ImportMetadata {
  name: string;
  category: string | null;
  description: string | null;
  designer: string | null;
  license: string | null;
  notes: string | null;
  tags: string[];
}

export interface ImportPlanFile {
  id: string;
  versionId: string;
  originalPath: string;
  path: string;
  size: number;
  hash: string;
  kind: CatalogFile['fileType'];
  include: boolean;
}

export interface ImportPlan {
  schemaVersion: 1;
  metadata: ImportMetadata;
  files: ImportPlanFile[];
  warnings: string[];
  duplicates: Array<{ projectId: string; name: string; matchingFiles: number; storageKind?: 'managed' | 'legacy' }>;
}

export interface ImportIntake {
  configured: boolean;
  prepared: boolean;
  uploads: Array<{ id: string; name: string; size: number; fileCount: number }>;
  plan: ImportPlan | null;
  lastError: string | null;
  publishedPath: string | null;
}

export interface ImportIntakeResult {
  intake: ImportIntake;
  revision: number;
  projectId?: string;
}

export interface ImportSource {
  url: string;
  canonicalUrl: string;
  key: string;
  provider: 'makerworld' | 'thingiverse' | 'printables' | 'thangs' | 'other' | 'local';
  modelId: string | null;
  profileId: string | null;
}

export interface ImportSubmission {
  id: string;
  withdrawnAt?: string | null;
  requester: HouseholdUser;
  sourceUrl: string;
  intent?: 'save' | 'print';
  profileId?: string | null;
  print?: (PrintIntent & { swatch: PrintSwatch | null }) | null;
  printRequestId?: string | null;
  title: string | null;
  notes: string | null;
  createdAt: string;
}

export interface PendingFulfillment extends Omit<ImportSubmission, 'sourceUrl' | 'print' | 'intent'> {
  importId: string | null;
  sourceUrl: string | null;
  projectId: string;
  projectName: string;
  intent: 'print';
  print: PrintIntent & { swatch: PrintSwatch | null };
}

export interface PrintReceipt {
  id: string;
  importId: string | null;
  projectId: string | null;
  projectName: string;
  createdAt: string;
  print: PendingFulfillment['print'];
  requester: HouseholdUser;
  notes: string | null;
  importStatus: ImportStatus | null;
  withdrawnAt: string | null;
  printRequestId: string | null;
  profileId: string | null;
}

export interface SubmitFulfillment extends PrintIntent {
  projectId: string;
  submissionKey: string;
  notes?: string | null;
}

export interface ConfirmFulfillment {
  expectedRevision: number;
  projectId: string;
  selected: PrintRequestSelection[];
  optionId?: string;
  optionVersion?: string;
  variantNote?: string | null;
}

export interface ImportRequest {
  id: string;
  pendingPrintCount?: number;
  source: ImportSource;
  title: string | null;
  status: ImportStatus;
  revision: number;
  /** Returned to operators on the last page of submissions for this revision. */
  membershipVersion?: string;
  nextSubmissions?: string;
  projectId: string | null;
  createdAt: string;
  updatedAt: string;
  submissions: ImportSubmission[];
  history: Array<{
    id: string;
    actor: HouseholdUser;
    status: ImportStatus;
    note: string | null;
    createdAt: string;
  }>;
}

export interface ImportMatch {
  source: ImportSource;
  projects: Array<{ id: string; name: string; available: boolean; storageKind?: 'managed' | 'legacy' }>;
  pending: { id: string; status: ImportStatus } | null;
}

export interface ImportPage {
  items: ImportRequest[];
  page: number;
  pageSize: number;
  total: number;
}

export interface SubmitImport {
  url: string;
  startReview?: boolean;
  intent?: 'save' | 'print';
  print?: PrintIntent;
  projectId?: string;
  title?: string;
  notes?: string;
  submissionKey: string;
}
