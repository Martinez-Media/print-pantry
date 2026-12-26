import { isDeepStrictEqual } from 'node:util';
import { displayNameSql } from './display-language.js';
import { isProjectId, type PrintOption, type PrintRequestSelection, type SubmitPrintRequest } from '@print-pantry/contracts';
import type { PoolClient } from 'pg';
import { openManagedFile } from './files.js';
import { choiceVersion, RequestError, type Connection } from './print-core.js';

export const optionFields = `id, project_id AS "projectId", name, is_default AS "isDefault", variant_note AS "variantNote", selected`;
export type OptionRow = Omit<PrintOption, 'version' | 'available'>;

export function optionVersion({ id, projectId, name, isDefault, variantNote, selected }: OptionRow) {
  return choiceVersion(id, projectId, name, isDefault, variantNote, normalizedSelection(selected));
}

type FileSnapshot = {
  id: string; name: string; project_relative_path: string; relative_path: string;
  kind: string; extension: string; version_id: string; size_bytes: string; mtime_ms: string;
  content_hash: string; count: number;
};

export function normalizedSelection(selected: PrintRequestSelection[]) {
  const files = selected.map(({ assetId, versionId, count = 1 }) =>
    ({ assetId: assetId.toLowerCase(), versionId: versionId.toLowerCase(), count }))
    .sort((a, b) => a.assetId.localeCompare(b.assetId));
  if (!files.length || new Set(files.map((file) => file.assetId)).size !== files.length ||
    new Set(files.map((file) => file.versionId)).size !== files.length) {
    throw new RequestError(400, 'Select each asset and version only once');
  }
  return files;
}

export async function projectName(client: Connection, projectId: string, lock: boolean) {
  if (!isProjectId(projectId)) throw new RequestError(400, 'Invalid project ID');
  const [project] = (await client.query<{ name: string; missing_at: Date | null; storage_kind: string }>(
    `SELECT ${displayNameSql()} AS name, missing_at, storage_kind FROM projects p WHERE id = $1 ${lock ? 'FOR SHARE' : ''}`, [projectId],
  )).rows;
  if (!project) throw new RequestError(404, 'Project not found');
  if (project.storage_kind !== 'managed') throw new RequestError(409, 'Project must be migrated to managed storage', undefined, 'file_unavailable');
  if (project.missing_at) throw new RequestError(410, 'Project is unavailable; refresh the catalog', undefined, 'file_unavailable');
  return project.name;
}

export function eligibleType(kind: string) {
  return ['mesh', 'source', 'print'].includes(kind);
}

export async function selectionFiles(
  client: Connection, projectId: string, selected: PrintRequestSelection[], lock: boolean, pinnedRequest = false,
) {
  const selection = normalizedSelection(selected);
  const { rows } = await client.query<FileSnapshot & { storage_kind: string; missing: boolean }>(
    `SELECT a.id, coalesce(v.display_name,a.name) AS name, a.project_relative_path, a.relative_path, a.kind, a.extension, a.storage_kind,
            a.size_bytes, a.mtime_ms, v.content_hash, v.id AS version_id, s.count,
            (a.missing_at IS NOT NULL OR v.missing_at IS NOT NULL OR v.size_bytes <> a.size_bytes) AS missing
     FROM jsonb_to_recordset($1::jsonb) AS s("assetId" uuid, "versionId" uuid, count int)
     JOIN assets a ON a.id = s."assetId" AND a.project_id = $2
     JOIN asset_versions v ON v.id = s."versionId" AND v.asset_id = a.id AND v.id = a.current_version_id
     WHERE ($3::boolean OR a.retired_at IS NULL)
     ORDER BY a.id ${lock ? 'FOR SHARE OF a, v' : ''}`, [JSON.stringify(selection), projectId, pinnedRequest],
  );
  if (rows.length !== selection.length || rows.some((file) => file.missing)) {
    throw new RequestError(410, 'Selected version is unavailable; refresh and choose current files from this project', undefined, 'file_unavailable');
  }
  if (rows.some((file) => file.storage_kind !== 'managed')) throw new RequestError(409, 'Managed files are required', undefined, 'file_unavailable');
  if (rows.some((file) => !eligibleType(file.kind))) {
    throw new RequestError(400, 'Select only models, source files or print files; submit a new request for a different selection');
  }
  return rows;
}

export async function optionFor(client: PoolClient, input: SubmitPrintRequest) {
  const { projectId, optionId, selected } = input;
  if (!optionId) {
    if (input.optionVersion) throw new RequestError(400, 'A print option version requires an option');
    return null;
  }
  const [option] = (await client.query<OptionRow>(
    `SELECT ${optionFields} FROM print_options WHERE id = $1 AND project_id = $2 FOR SHARE`,
    [optionId, projectId],
  )).rows;
  if (!option || input.optionVersion !== optionVersion(option) ||
      (selected && !isDeepStrictEqual(normalizedSelection(selected), normalizedSelection(option.selected)))) {
    throw new RequestError(409, 'Print option changed; refresh and review the selection again');
  }
  return option;
}

export async function requestFiles(client: Connection, requestId: string, lock: boolean) {
  const saved = await client.query<PrintRequestSelection & {
    project_id: string; content_hash: string; size_bytes: string; updated: string; file_type: string;
  }>(
    `SELECT r.project_id, r.updated_at::text AS updated, f.asset_id AS "assetId", f.version_id AS "versionId",
            f.count, f.content_hash, f.size_bytes, f.file_type
     FROM print_request_files f JOIN print_requests r ON f.request_id = r.id
     WHERE r.id = $1 ORDER BY f.asset_id ${lock ? 'FOR SHARE OF f, r' : ''}`, [requestId],
  );
  const first = saved.rows[0];
  if (!first) throw new RequestError(404, 'Request or exact selection not found');
  await projectName(client, first.project_id, lock);
  if (saved.rows.some((file) => !eligibleType(file.file_type))) {
    throw new RequestError(409, 'Non-printable selection; decline or cancel and submit a new request with printable files');
  }
  const files = await selectionFiles(client, first.project_id, saved.rows, lock, true);
  if (files.some((file, index) => file.content_hash !== saved.rows[index].content_hash ||
      file.size_bytes !== saved.rows[index].size_bytes || file.kind !== saved.rows[index].file_type)) {
    throw new RequestError(409, 'Selected files no longer match the requested versions', undefined, 'file_unavailable');
  }
  return { files, updated: first.updated, projectId: first.project_id };
}

export async function preflight(root: string | undefined, files: FileSnapshot[]) {
  for (const file of files) {
    const handle = await openManagedFile(root, file);
    await handle.close();
  }
}

export function assertUnchanged<T>(before: T, after: T) {
  if (!isDeepStrictEqual(before, after)) throw new RequestError(409, 'Selection changed; refresh and retry');
}
