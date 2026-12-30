import { isProjectId, orderedFiles, projectIdPattern, type MeshColors, type ModelColor } from '@print-pantry/contracts';
import { displayNameSql, englishTitleSchema } from './display-language.js';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { FileHandle } from 'node:fs/promises';
import type { createPool } from '@print-pantry/db';
import { Invalid3mfError, read3mfRenderGeometryFromHandle } from '@print-pantry/indexer';
import sharp from 'sharp';
import { clientPath, fileVariant, InvalidLibraryPathError, LibraryUnavailableError, ManagedFileChangedError,
  openLibraryFile, openManagedFile, validateRelativePath } from './files.js';
import { InvalidMeshError, maxStlPreviewBytes, MeshChangedError, readStlGeometry } from './mesh-preview.js';
import { meshResponse, singleColor } from './mesh-response.js';
import { renderColorMask, renderMesh } from './mesh-render.js';
import { createPreviewCache, previewKey, type Preview } from './preview-cache.js';
import { createPosterStore } from './poster-store.js';
import type { PreviewWorker } from './preview-worker.js';
import { validatedImageType } from './image-validation.js';
import { createPreviewLimiter, PreviewBusyError } from './preview-limit.js';
import type { createAuth, User } from './auth.js';

type Pool = ReturnType<typeof createPool>;
type Auth = ReturnType<typeof createAuth>;
export type ScanResult = {
  id: string; status: string; filesSeen: number; hashedFiles: number; errorsCount: number;
  startedAt: Date; finishedAt: Date | null; message?: string | null;
};
export type Indexer = {
  rescan(): Promise<ScanResult>;
  reconcileInterruptedScans?(): Promise<boolean>;
  getStatus(): { running: boolean; lastScan: ScanResult | null };
};
export type ThumbnailReader = (handle: FileHandle) => Promise<{ mimeType: string; bytes: Buffer } | null>;
export type GeometryReader = (handle: FileHandle, colored?: boolean) => Promise<{
  colors?: MeshColors;
  triangles: [[number, number, number], [number, number, number], [number, number, number]][];
  sampled: boolean;
}>;
export type CatalogOptions = {
  pool: Pool; root?: string; indexer: Indexer;
  managedRoot?: string;
  managedClientMountPrefix?: string;
  read3mfThumbnail?: ThumbnailReader;
  read3mfGeometry?: GeometryReader;
  previews?: PreviewWorker;
};

type ProjectRow = {
  original_name: string; english_title: string | null;
  storage_kind: 'legacy' | 'managed';
  id: string; name: string; relative_path: string; category_path: string | null;
  description: string | null; tags: string[]; missing_at: Date | string | null;
  asset_count: number; preview_asset_id: string | null;
};
type DetailRow = ProjectRow & {
  designer: string | null; source_url: string | null; license: string | null; notes: string | null;
  is_boundary: boolean; metadata_version: string;
};
type AssetRow = {
  retired_at: Date | null;
  storage_kind: 'legacy' | 'managed';
  id: string; project_id: string; relative_path: string; project_relative_path: string;
  name: string; kind: string; extension: string; sort_order: number; size_bytes: string | number;
  mtime_ms: string | number; current_version_id: string | null; missing_at: Date | null;
  validation_error: string | null; content_hash: string | null;
};
type ScanRow = {
  id: string; status: string; started_at: Date; finished_at: Date | null;
  files_seen: number; hashed_files: number; errors_count: number; message: string | null;
};

const uuid = '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
const idParams = { type: 'object', required: ['id'], properties: { id: { type: 'string', pattern: uuid } } } as const;
const projectParams = { type: 'object', required: ['id'], properties: { id: { type: 'string', pattern: projectIdPattern } } } as const;
const maxImagePreviewBytes = 8 * 1024 * 1024;
const previewPriority = `CASE WHEN a.kind = 'image' THEN 0 WHEN lower(a.extension) = '.stl' THEN 1 ELSE 2 END`;
const previewable = `a.current_version_id IS NOT NULL AND a.storage_kind = p.storage_kind AND
  a.retired_at IS NULL AND a.missing_at IS NULL AND
  (a.kind <> 'image' OR a.size_bytes <= ${maxImagePreviewBytes}) AND
  (lower(a.extension) <> '.stl' OR a.size_bytes <= ${maxStlPreviewBytes}) AND
  NOT EXISTS (SELECT 1 FROM asset_versions v WHERE v.id = a.current_version_id AND v.validation_error IS NOT NULL)
  AND ((a.kind = 'image' AND lower(a.extension) IN ('.png','.jpg','.jpeg','.gif','.webp'))
  OR (a.kind = 'mesh' AND lower(a.extension) IN ('.stl','.3mf')))`;
const projectColumns = (name = displayNameSql()) => `p.id::text AS id, ${name} AS name, p.name AS original_name, p.english_title,
  p.storage_kind, p.relative_path, c.relative_path AS category_path, p.description, p.tags, p.missing_at,
  (SELECT count(*)::int FROM assets a WHERE a.project_id = p.id AND a.retired_at IS NULL AND a.missing_at IS NULL) AS asset_count,
  coalesce(
    (SELECT a.id FROM assets a WHERE a.id = p.preview_asset_id AND a.project_id = p.id AND ${previewable}),
    (SELECT a.id FROM assets a WHERE a.project_id = p.id AND ${previewable}
       ORDER BY ${previewPriority}, a.sort_order, a.id LIMIT 1)
  ) AS preview_asset_id`;
const metadataVersionSql = `encode(sha256(convert_to(jsonb_build_array(p.id, p.english_title, p.review_title, p.description,
  p.tags, p.designer, p.source_url, p.license, p.notes)::text, 'UTF8')), 'hex')`;
const searchableProject = `coalesce(p.name,'') || ' ' || coalesce(p.description,'') ||
  ' ' || coalesce(print_pantry_tags_text(p.tags),'') || ' ' || coalesce(p.designer,'') ||
  ' ' || coalesce(p.source_url,'') || ' ' || coalesce(p.license,'')`;
const searchableCategory = `to_tsvector('simple', coalesce(c.name,'') || ' ' || coalesce(c.relative_path,''))`;

function safeSource(source: string | null): string | null {
  if (!source) return null;
  try {
    const url = new URL(source);
    return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password
      ? url.href : null;
  } catch { return null; }
}

function summary(row: ProjectRow, mount?: string) {
  const segments = row.category_path?.split('/') ?? [];
  return {
    id: row.id, name: row.name, originalName: row.original_name, englishTitle: row.english_title, storageKind: row.storage_kind, category: segments[0] ?? null,
    subcategory: segments.slice(1).join('/') || null,
    description: row.description, tags: row.tags, available: !row.missing_at,
    assetCount: Number(row.asset_count), clientPath: clientPath(mount, row.relative_path),
    previewUrl: row.preview_asset_id ? `/api/catalog/projects/${row.id}/preview?renderer=4` : null,
  };
}

async function scanStatus(pool: Pool, indexer: Indexer) {
  const latest = async () => (await pool.query<ScanRow>(
    `SELECT id, status, started_at, finished_at, files_seen, hashed_files, errors_count, message FROM scan_runs
     ORDER BY (status = 'running') DESC, started_at DESC, id DESC LIMIT 1`,
  )).rows[0];
  let row = await latest();
  if (row?.status === 'running' && !indexer.getStatus().running && await indexer.reconcileInterruptedScans?.()) {
    row = await latest();
  }
  const successful = await pool.query<{ finished_at: Date }>(
    "SELECT finished_at FROM scan_runs WHERE status = 'succeeded' ORDER BY finished_at DESC LIMIT 1",
  );
  const live = indexer.getStatus();
  const last = row ? {
    id: row.id, status: row.status, startedAt: row.started_at, finishedAt: row.finished_at,
    filesSeen: row.files_seen, hashedFiles: row.hashed_files, errorsCount: row.errors_count, message: row.message,
  } : live.lastScan;
  const state = live.running ? 'running' : last?.status ?? 'never';
  return {
    state,
    lastSuccessfulAt: successful.rows[0]?.finished_at ?? null,
    lastError: last && state !== 'running' && state !== 'succeeded' ? last.message ?? `${last.errorsCount} indexing errors` : null,
    lastScan: last,
  };
}

async function projectById(pool: Pool, id: string, storageKind = 'managed'): Promise<DetailRow | undefined> {
  if (!isProjectId(id)) return undefined;
  const result = await pool.query<DetailRow>(
    `SELECT ${projectColumns()}, p.designer, p.source_url, p.license, p.notes, ${metadataVersionSql} AS metadata_version,
       (p.storage_kind = 'legacy' AND EXISTS
         (SELECT 1 FROM project_boundary_overrides o WHERE o.relative_path = p.relative_path)) AS is_boundary
     FROM projects p LEFT JOIN categories c ON c.id = p.category_id WHERE p.id = $1 AND p.storage_kind = $2`,
    [id, storageKind],
  );
  return result.rows[0];
}

const managedAssets = `SELECT a.id, a.project_id, p.storage_kind, a.relative_path, a.project_relative_path, a.name, a.kind,
       a.extension, a.sort_order, a.size_bytes, a.mtime_ms, a.current_version_id,
       a.missing_at, a.retired_at, v.validation_error, v.content_hash FROM assets a JOIN projects p ON p.id = a.project_id
       LEFT JOIN asset_versions v ON v.id = a.current_version_id
       WHERE p.storage_kind = 'managed' AND a.storage_kind = 'managed'
         AND ($2::uuid IS NULL OR a.relative_path NOT LIKE 'generated/%' OR EXISTS (
           SELECT 1 FROM print_request_files f JOIN print_requests r ON r.id=f.request_id
           WHERE f.asset_id=a.id AND r.requester_id=$2))`;

async function assetById(pool: Pick<Pool, 'query'>, id: string, viewer?: User): Promise<AssetRow | undefined> {
  const result = await pool.query<AssetRow>(
    `${managedAssets} AND a.id = $1`,
    [id, viewer?.role === 'requester' ? viewer.id : null],
  );
  return result.rows[0];
}

function assetResponse(row: AssetRow, sourceAccess: boolean, mount?: string) {
  const extension = row.extension.toLowerCase();
  const previewEligible = !row.missing_at && (!row.validation_error || extension === '.3mf') &&
    (row.kind !== 'image' || Number(row.size_bytes) <= maxImagePreviewBytes) &&
    (extension !== '.stl' || Number(row.size_bytes) <= maxStlPreviewBytes);
  return {
    id: row.id, versionId: row.current_version_id, name: row.name,
    ...(row.kind === 'mesh' && ['.3mf', '.stl'].includes(extension) && row.current_version_id && !row.missing_at &&
      { printVersion: row.current_version_id }),
    relativePath: sourceAccess ? row.project_relative_path : null,
    variant: sourceAccess ? fileVariant(row.project_relative_path) : null,
    fileType: row.kind, extension: row.extension, size: Number(row.size_bytes),
    available: !row.missing_at && !!row.current_version_id,
    clientPath: sourceAccess ? clientPath(mount, row.relative_path) : null,
    downloadUrl: sourceAccess
      ? `/api/catalog/assets/${row.id}/download${row.current_version_id ? `?versionId=${row.current_version_id}` : ''}`
      : null,
    previewUrl: previewEligible && !!row.current_version_id && ((row.kind === 'image' &&
      ['.png', '.jpg', '.jpeg', '.gif', '.webp'].includes(extension)) ||
      (row.kind === 'mesh' && ['.stl', '.3mf'].includes(extension))) ?
      `/api/catalog/assets/${row.id}/preview?renderer=4` : null,
    geometryUrl: sourceAccess && previewEligible && row.kind === 'mesh' && ['.stl', '.3mf'].includes(extension) ?
      `/api/catalog/assets/${row.id}/geometry` : null,
  };
}

export function libraryError(reply: FastifyReply, error: unknown) {
  if (error instanceof ManagedFileChangedError) return reply.code(409).send({ error: error.message, code: 'file_unavailable' });
  if (error instanceof InvalidLibraryPathError) return reply.code(422).send({ error: error.message });
  if (error instanceof InvalidMeshError) return reply.code(422).send({ error: error.message });
  if (error instanceof Invalid3mfError) return reply.code(422).send({ error: 'Invalid or unsupported 3MF preview' });
  if (error instanceof MeshChangedError) return reply.code(409).send({ error: error.message });
  if (error instanceof PreviewBusyError) {
    reply.header('Retry-After', '2');
    return reply.code(503).send({ error: error.message });
  }
  if (error instanceof LibraryUnavailableError) return reply.code(503).send({ error: error.message, code: 'file_unavailable' });
  if (error instanceof Error && 'code' in error &&
    (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
    return reply.code(410).send({ error: 'Managed file is no longer available; ask an operator to inspect storage', code: 'file_unavailable' });
  }
  if (error instanceof Error && 'code' in error && error.code === 'ELOOP') {
    return reply.code(422).send({ error: 'Symlinked library paths are not allowed' });
  }
  if (error instanceof Error && 'code' in error &&
    (error.code === 'EACCES' || error.code === 'EIO' || error.code === 'ENETUNREACH')) {
    return reply.code(503).send({ error: 'Library storage is unavailable', code: 'file_unavailable' });
  }
  throw error;
}

export function registerCatalog(server: FastifyInstance, options: CatalogOptions, auth: Auth, intakeRoot?: string) {
  const { pool, indexer } = options;
  function managedRoot(): string {
    if (!options.managedRoot) {
      const error = new LibraryUnavailableError();
      error.message = 'Managed storage is unavailable';
      throw error;
    }
    return options.managedRoot;
  }
  // Admit a whole catalog page without running more than two decoders at once.
  const preview = createPreviewLimiter(2, 48);
  const cached = createPreviewCache();
  const palettes = new Map<string, ModelColor[]>();
  function remember(version: string, colors?: MeshColors): ModelColor[] {
    const palette = colors?.palette ?? [singleColor];
    if (palettes.size >= 256) palettes.delete(palettes.keys().next().value!);
    palettes.set(version, palette);
    return palette;
  }
  const store = options.previews && intakeRoot ? createPosterStore(intakeRoot, server.log) : undefined;
  let rescanPending: Promise<void> | undefined;
  let rescanError: { previousId?: string; message: string } | undefined;

  server.addHook('onReady', async () => { await indexer.reconcileInterruptedScans?.(); });
  server.addHook('onClose', async () => { await rescanPending; });

  server.get('/library/legacy-scan', { preHandler: auth.operatorOnly }, async () => {
    const scan = await scanStatus(pool, indexer);
    const running = Boolean(rescanPending) || scan.state === 'running';
    const failure = !running && rescanError?.previousId === scan.lastScan?.id ? rescanError?.message : null;
    const errors = !running && scan.lastScan?.id ? await pool.query<{ relative_path: string | null; code: string; message: string }>(
      'SELECT relative_path, code, message FROM scan_errors WHERE run_id = $1 ORDER BY relative_path NULLS FIRST LIMIT 25',
      [scan.lastScan.id],
    ) : null;
    return { configured: Boolean(options.root), scan: { ...scan, state: running ? 'running' : failure ? 'failed' : scan.state,
      lastError: running ? null : failure ?? scan.lastError, errors: errors?.rows ?? [] } };
  });

  server.post('/library/legacy-scan', { preHandler: auth.operatorOnly }, async (_request, reply) => {
    if (!options.root) return reply.code(503).send({ error: 'Configure LEGACY_LIBRARY_ROOT to index a library for migration' });
    const scan = await scanStatus(pool, indexer);
    if (rescanPending || scan.state === 'running') {
      return reply.code(409).send({ error: 'A rescan is already running' });
    }
    rescanError = undefined;
    rescanPending = indexer.rescan()
      .then(() => undefined)
      .catch((error: unknown) => {
        rescanError = { previousId: scan.lastScan?.id,
          message: error instanceof Error ? error.message : 'Legacy migration indexing failed; check the server log' };
        server.log.error({ err: error }, 'Legacy migration indexing failed');
      })
      .finally(() => { rescanPending = undefined; });
    return reply.code(202).send({ scan: { ...scan, state: 'running', lastError: null } });
  });

  server.get<{ Querystring: { q?: string; category?: string; fileType?: string; page?: string; pageSize?: string } }>(
    '/catalog/projects', {
      preHandler: auth.authenticate,
      schema: { querystring: {
        type: 'object', additionalProperties: false,
        properties: {
          q: { type: 'string', maxLength: 150 }, category: { type: 'string', maxLength: 200 },
          fileType: { type: 'string', enum: ['mesh', 'source', 'image', 'document', 'print', 'other'] },
          page: { type: 'string', pattern: '^[1-9][0-9]{0,5}$' },
          pageSize: { type: 'string', pattern: '^[1-9][0-9]{0,2}$' },
        },
      } },
    }, async (request) => {
      const user = auth.currentUser(request);
      const { q = '', category, fileType } = request.query;
      const page = Math.min(Number(request.query.page ?? 1), 100000);
      const pageSize = Math.min(Number(request.query.pageSize ?? 24), 50);
      // Only the operator's vector matches projects_search_idx. The asset index
      // lacks version display names and includes private paths; terms may span fields.
      const projectMatch = user.role === 'operator'
        ? `p.id IN (SELECT p.id FROM projects p WHERE p.storage_kind = 'managed' AND
            to_tsvector('simple', ${searchableProject} || ' ' || coalesce(p.notes,'')) @@ plainto_tsquery('simple', $1))`
        : `to_tsvector('simple', ${searchableProject}) @@ plainto_tsquery('simple', $1)`;
      const where = `p.storage_kind = 'managed' AND ($1 = '' OR
        ${projectMatch}
        OR p.category_id IN (SELECT c.id FROM categories c WHERE ${searchableCategory} @@ plainto_tsquery('simple', $1))
        OR to_tsvector('simple', coalesce(p.english_title,'') || ' ' || coalesce(p.review_title,'')) @@ plainto_tsquery('simple', $1)
        OR EXISTS (SELECT 1 FROM assets a LEFT JOIN asset_versions av ON av.id=a.current_version_id AND av.asset_id=a.id
          WHERE a.project_id = p.id AND a.retired_at IS NULL AND
          to_tsvector('simple', coalesce(a.name,'') || ' ' || coalesce(av.display_name,'')${user.canAccessSourceFiles ? " || ' ' || coalesce(a.project_relative_path,'')" : ''})
          @@ plainto_tsquery('simple', $1)))
        AND ($2::text IS NULL OR split_part(c.relative_path, '/', 1) = $2)
        AND ($3::text IS NULL OR EXISTS (SELECT 1 FROM assets a WHERE a.project_id = p.id
          AND a.retired_at IS NULL AND a.missing_at IS NULL AND a.kind = $3))`;
      // One statement snapshot. Keep the shared matches narrow and hydrate only the page;
      // aggregating over all matches still returns inventory when OFFSET skips every row.
      const { rows: [result] } = await pool.query<{
        total: number; snapshot: string; categories: string[]; items: ProjectRow[] | null;
      }>(
        `WITH matches AS MATERIALIZED (
           SELECT p.id, ${displayNameSql()} AS name
           FROM projects p LEFT JOIN categories c ON c.id = p.category_id WHERE ${where}
         ), page AS MATERIALIZED (
           SELECT id, name, lower(name) AS sort_key FROM matches ORDER BY sort_key, id LIMIT $4 OFFSET $5
         )
         SELECT count(*)::int AS total,
           coalesce(bit_xor(hashtextextended(id::text || ':' || name, 0)), 0)::text AS snapshot,
           ARRAY(SELECT DISTINCT split_part(c.relative_path, '/', 1) AS category
             FROM categories c WHERE EXISTS (SELECT 1 FROM projects p WHERE p.category_id = c.id AND p.storage_kind = 'managed')
             ORDER BY category) AS categories,
           (SELECT json_agg(item ORDER BY page.sort_key, page.id)
            FROM page JOIN projects p ON p.id = page.id LEFT JOIN categories c ON c.id = p.category_id
            CROSS JOIN LATERAL (SELECT ${projectColumns('page.name')}) item) AS items
         FROM matches`,
        [q.trim(), category ?? null, fileType ?? null, pageSize, (page - 1) * pageSize],
      );
      return {
        ...result, items: (result.items ?? []).map(row => summary(row, user.canAccessSourceFiles ? options.managedClientMountPrefix : undefined)),
        page, pageSize, fileTypes: ['mesh', 'source', 'image', 'document', 'print', 'other'],
      };
    },
  );

  server.get<{ Params: { id: string } }>('/catalog/projects/:id', {
    preHandler: auth.authenticate, schema: { params: projectParams },
  }, async (request, reply) => {
    const user = auth.currentUser(request);
    const row = await projectById(pool, request.params.id);
    if (!row) return reply.code(404).send({ error: 'Project not found' });
    const assets = await pool.query<AssetRow>(
      `SELECT a.id, a.project_id, p.storage_kind, a.relative_path, a.project_relative_path, coalesce(v.display_name,a.name) AS name, a.kind,
         a.extension, a.sort_order, a.size_bytes, a.mtime_ms, a.current_version_id,
         a.missing_at, v.validation_error FROM assets a JOIN projects p ON p.id = a.project_id
         LEFT JOIN asset_versions v ON v.id = a.current_version_id AND v.asset_id=a.id WHERE a.project_id = $1 AND a.storage_kind = 'managed' AND a.retired_at IS NULL`,
      [row.id],
    );
    return { project: {
      ...summary(row, user.canAccessSourceFiles ? options.managedClientMountPrefix : undefined),
      designer: row.designer, sourceUrl: safeSource(row.source_url),
      metadataVersion: user.role === 'operator' ? row.metadata_version : null,
      license: row.license, notes: user.role === 'operator' ? row.notes : null, isBoundary: row.is_boundary,
      files: orderedFiles(assets.rows, (asset) => asset.project_relative_path)
        .map((asset) => assetResponse(asset, user.canAccessSourceFiles, options.managedClientMountPrefix)),
    } };
  });

  server.patch<{ Params: { id: string }; Body: {
    metadataVersion?: string;
    description?: string | null; tags?: string[]; designer?: string | null;
    englishTitle?: string | null;
    sourceUrl?: string | null; license?: string | null; notes?: string | null;
  } }>('/catalog/projects/:id', {
    preHandler: auth.operatorOnly,
    schema: {
      params: projectParams,
      body: {
        type: 'object', additionalProperties: false, minProperties: 1,
        properties: {
          metadataVersion: { type: 'string', pattern: '^[0-9a-f]{64}$' },
          description: { type: ['string', 'null'], maxLength: 10000 },
          englishTitle: englishTitleSchema,
          tags: { type: 'array', maxItems: 30, uniqueItems: true, items: { type: 'string', minLength: 1, maxLength: 64 } },
          designer: { type: ['string', 'null'], maxLength: 256 },
          sourceUrl: { type: ['string', 'null'], maxLength: 2048 },
          license: { type: ['string', 'null'], maxLength: 512 },
          notes: { type: ['string', 'null'], maxLength: 10000 },
        },
      },
    },
  }, async (request, reply) => {
    const fields: Record<string, string> = {
      description: 'description', tags: 'tags', designer: 'designer', sourceUrl: 'source_url',
      license: 'license', notes: 'notes', englishTitle: 'english_title',
    };
    const input = request.body;
    if (input.englishTitle !== undefined) input.englishTitle = input.englishTitle?.trim() || null;
    if (!isProjectId(request.params.id)) return reply.code(400).send({ error: 'Invalid project ID' });
    if (input.sourceUrl && !safeSource(input.sourceUrl)) {
      return reply.code(400).send({ error: 'Source URL must use http or https' });
    }
    const keys = Object.keys(fields).filter(key => Object.hasOwn(input, key));
    if (!keys.length) return reply.code(400).send({ error: 'At least one metadata field is required' });
    const values = keys.map((key) => input[key as keyof typeof input]);
    const result = input.metadataVersion && await pool.query<ProjectRow & { metadata_version: string }>(
      `WITH edited AS (
         UPDATE projects p SET ${keys.map((key, index) => `${fields[key]} = $${index + 3}`).join(', ')},
           updated_at = now()
         WHERE p.id = $1 AND p.storage_kind = 'managed' AND ${metadataVersionSql} = $2
         RETURNING p.*
       ) SELECT ${projectColumns()}, ${metadataVersionSql} AS metadata_version
         FROM edited p LEFT JOIN categories c ON c.id = p.category_id`,
      [request.params.id, input.metadataVersion, ...values],
    );
    if (!result || !result.rowCount) {
      const existing = await pool.query("SELECT id FROM projects WHERE id = $1 AND storage_kind = 'managed'", [request.params.id]);
      if (!existing.rowCount) return reply.code(404).send({ error: 'Project not found' });
      if (!input.metadataVersion) return reply.code(400).send({ error: 'A metadata version is required' });
      return reply.code(409).send({ error: 'Project metadata changed. Reload the project before editing again.' });
    }
    const project = result.rows[0];
    return { project: { ...summary(project, options.managedClientMountPrefix), metadataVersion: project.metadata_version } };
  });

  server.put<{ Body: { projectId: string; isBoundary: boolean } |
    { relativePath: string; kind: 'project' | 'collection' } }>('/library/legacy-boundaries', {
    preHandler: auth.operatorOnly,
    schema: { body: {
      oneOf: [
        {
          type: 'object', additionalProperties: false, required: ['projectId', 'isBoundary'],
          properties: { projectId: { type: 'string', pattern: projectIdPattern }, isBoundary: { type: 'boolean' } },
        },
        {
          type: 'object', additionalProperties: false, required: ['relativePath', 'kind'],
          properties: {
            relativePath: { type: 'string', minLength: 1, maxLength: 2048 },
            kind: { type: 'string', enum: ['project', 'collection'] },
          },
        },
      ],
    } },
  }, async (request, reply) => {
    if (!options.root) return reply.code(503).send({ error: 'Configure LEGACY_LIBRARY_ROOT before changing legacy migration boundaries' });
    let relativePath: string;
    let kind: 'project' | 'collection' = 'project';
    let isBoundary = true;
    let projectId: string | null = null;
    if ('projectId' in request.body) {
      const project = await projectById(pool, request.body.projectId, 'legacy');
      if (!project) return reply.code(404).send({ error: 'Project not found' });
      if (project.storage_kind === 'managed') {
        return reply.code(400).send({ error: 'Boundary overrides apply only to legacy projects' });
      }
      relativePath = project.relative_path;
      isBoundary = request.body.isBoundary;
      projectId = project.id;
    } else {
      relativePath = request.body.relativePath;
      kind = request.body.kind;
    }
    try {
      validateRelativePath(relativePath);
    } catch (error) {
      return libraryError(reply, error);
    }
    if (isBoundary) {
      await pool.query(
        `INSERT INTO project_boundary_overrides (relative_path, kind) VALUES ($1, $2)
         ON CONFLICT (relative_path) DO UPDATE SET kind = EXCLUDED.kind`,
        [relativePath, kind],
      );
    } else {
      await pool.query('DELETE FROM project_boundary_overrides WHERE relative_path = $1', [relativePath]);
    }
    return { projectId, relativePath, kind, isBoundary };
  });

  server.delete<{ Body: { relativePath: string } }>('/library/legacy-boundaries', {
    preHandler: auth.operatorOnly,
    schema: { body: {
      type: 'object', additionalProperties: false, required: ['relativePath'],
      properties: { relativePath: { type: 'string', minLength: 1, maxLength: 2048 } },
    } },
  }, async (request, reply) => {
    if (!options.root) return reply.code(503).send({ error: 'Configure LEGACY_LIBRARY_ROOT before changing legacy migration boundaries' });
    try {
      validateRelativePath(request.body.relativePath);
    } catch (error) {
      return libraryError(reply, error);
    }
    await pool.query('DELETE FROM project_boundary_overrides WHERE relative_path = $1', [request.body.relativePath]);
    return reply.code(204).send();
  });

  server.get<{ Params: { id: string }; Querystring: { versionId?: string } }>('/catalog/assets/:id/download', {
    preHandler: auth.sourceFilesOnly,
    schema: {
      params: idParams, querystring: {
        type: 'object', additionalProperties: false,
        properties: { versionId: { type: 'string', pattern: uuid } },
      },
    },
  }, async (request, reply) => {
    const asset = await assetById(pool, request.params.id, auth.currentUser(request));
    if (!asset) return reply.code(404).send({ error: 'Asset not found' });
    if (asset.missing_at || !asset.current_version_id ||
      (request.query.versionId && request.query.versionId !== asset.current_version_id)) {
      return reply.code(410).send({ error: 'Requested version is unavailable' });
    }
    try {
      const handle = await openManagedFile(managedRoot(), asset);
      const filename = Array.from(asset.name, (character) =>
        character === '"' || character === '\\' || character.codePointAt(0)! < 32
          ? '_' : character).join('');
      const asciiFilename = filename.replace(/[^\x20-\x7e]/g, '_');
      reply.header('Content-Type', 'application/octet-stream');
      reply.header('Content-Disposition', `attachment; filename="${asciiFilename}"; filename*=UTF-8''${encodeURIComponent(filename)}`);
      reply.header('Cache-Control', 'private, no-store');
      return reply.send(handle.createReadStream({ start: 0 }));
    } catch (error) {
      return libraryError(reply, error);
    }
  });

  async function staticPreview(asset: AssetRow, handle: FileHandle, size: number, original: boolean): Promise<Preview> {
    let image: Preview | null;
    if (asset.kind === 'image') {
      if (size > maxImagePreviewBytes) throw new InvalidMeshError('Image is too large to preview');
      const bytes = Buffer.alloc(size);
      if ((await handle.read(bytes, 0, size, 0)).bytesRead !== size) {
        throw new MeshChangedError('Image changed during preview');
      }
      const mimeType = validatedImageType(bytes);
      if (!mimeType) throw new InvalidMeshError('Image content is unsupported or invalid');
      // A plausible header and trailer do not guarantee decodable pixels. Restricted
      // photos are decoded by the resize below; originals still return unchanged bytes.
      if (original) {
        try {
          await sharp(bytes, { limitInputPixels: 16_000_000 }).resize(1, 1, { fastShrinkOnLoad: false }).raw().toBuffer();
        } catch {
          throw new InvalidMeshError('Image cannot be rendered as a preview');
        }
      }
      image = { bytes, mimeType };
    } else {
      const stl = asset.extension.toLowerCase() === '.stl';
      image = !stl && options.read3mfThumbnail ? await options.read3mfThumbnail(handle) : null;
      if (!image) {
        const geometry = stl ? await readStlGeometry(handle, size) : await read3mfRenderGeometryFromHandle(handle);
        return { bytes: await renderMesh(geometry.triangles, 960), mimeType: 'image/webp' };
      }
    }
    return image;
  }

  async function restrictedPreview(asset: AssetRow, image: Preview): Promise<Preview> {
    try {
      const resized = sharp(image.bytes, { limitInputPixels: 16_000_000 }).rotate()
        .resize(640, 640, { fit: 'inside', withoutEnlargement: true });
      if (image.mimeType === 'image/webp' && asset.kind === 'mesh') {
        return { bytes: await resized.webp({ quality: 90, effort: 2 }).toBuffer(), mimeType: 'image/webp' };
      }
      return { bytes: await resized.png().toBuffer(), mimeType: 'image/png' };
    } catch (error) {
      server.log.warn({ err: error, assetId: asset.id }, 'Could not generate a restricted image preview');
      throw new InvalidMeshError('Image cannot be rendered as a preview');
    }
  }

  function poster(asset: AssetRow, sourceAccess: boolean): Promise<Preview>;
  function poster(asset: AssetRow, sourceAccess: boolean, backfill: boolean): Promise<Preview | undefined>;
  async function poster(asset: AssetRow, sourceAccess: boolean, backfill?: boolean) {
    const { handle, stats } = await openLibraryFile(managedRoot(), asset.relative_path);
    try {
      if (stats.size !== Number(asset.size_bytes) || Math.abs(stats.mtimeMs - Number(asset.mtime_ms)) > 1) {
        throw new MeshChangedError('Preview source changed since indexing');
      }
      const key = `image:${asset.id}:${asset.current_version_id}:${asset.content_hash}`;
      const variant = `${key}:${sourceAccess ? 'original' : 'restricted'}`;
      // Skip existing entries by name during startup instead of reading the
      // entire disk cache into memory. Actual requests always verify the bytes.
      if (backfill !== undefined && store && await store.has(previewKey(variant, stats))) return;
      // An unrestricted standalone photo is the original, not a derivative.
      const primary = () => cached(`${key}:original`, handle, stats,
        () => staticPreview(asset, handle, stats.size, true), asset.kind === 'image' ? undefined : store, backfill);
      if (sourceAccess) return await primary();
      return await cached(variant, handle, stats,
        async () => restrictedPreview(asset, asset.kind === 'image'
          ? await staticPreview(asset, handle, stats.size, false) : await primary()), store, backfill);
    } finally {
      await handle.close();
    }
  }

  async function projectPoster<T>(id: string, viewer: User | undefined, render: (asset: AssetRow) => Promise<T>) {
    if (!isProjectId(id)) return;
    // Reserve a chance for each format even with many broken photos. Never retry
    // storage, access, file-change, or admission failures as a different asset.
    const { rows } = await pool.query<AssetRow>(
      `${managedAssets} AND p.id = $1 AND ${previewable}
         AND ($3::boolean OR lower(a.extension) <> '.3mf')
         AND ($4::boolean OR p.missing_at IS NULL)
       ORDER BY (a.id = p.preview_asset_id) DESC NULLS LAST,
         row_number() OVER (PARTITION BY ${previewPriority} ORDER BY a.sort_order, a.id),
         ${previewPriority}, a.sort_order, a.id LIMIT 4`,
      [id, viewer?.role === 'requester' ? viewer.id : null, !!options.read3mfThumbnail, !!viewer],
    );
    for (const asset of rows) {
      try { return await render(asset); }
      catch (error) {
        if (!(error instanceof InvalidMeshError || error instanceof Invalid3mfError) || asset === rows.at(-1)) throw error;
      }
    }
  }

  const worker = options.previews;
  if (worker && store) {
    server.addHook('onReady', async () => {
      worker.start(async (id, backfill) => {
        await projectPoster(id, undefined, async asset => {
          // Re-enter the limiter between variants, leaving a slot for interactive requests.
          if (asset.kind === 'mesh') await preview(() => poster(asset, true, backfill));
          await preview(() => poster(asset, false, backfill));
        });
      }, store.full, server.log);
    });
    server.addHook('onClose', () => worker.stop());
  }

  function sendPreview(reply: FastifyReply, { bytes, mimeType }: Preview) {
    reply.header('Content-Type', mimeType);
    reply.header('Content-Security-Policy', "default-src 'none'; sandbox");
    reply.header('X-Content-Type-Options', 'nosniff');
    return reply.send(bytes);
  }

  server.get<{ Params: { id: string } }>('/catalog/assets/:id/preview', {
    preHandler: auth.authenticate, schema: { params: idParams },
  }, async (request, reply) => {
    const user = auth.currentUser(request);
    const asset = await assetById(pool, request.params.id, user);
    if (!asset) return reply.code(404).send({ error: 'Asset not found' });
    if (asset.missing_at || !asset.current_version_id) return reply.code(410).send({ error: 'Preview source is unavailable' });
    // 3MF readers validate the current archive, independently of prior thumbnail selection rules.
    if (asset.validation_error && asset.extension.toLowerCase() !== '.3mf') {
      return reply.code(422).send({ error: 'Indexed preview is invalid; inspect scan status' });
    }
    try {
      const extension = asset.extension.toLowerCase();
      if (asset.kind !== 'image' && extension !== '.stl' && !(extension === '.3mf' && options.read3mfThumbnail)) {
        return reply.code(415).send({ error: 'Preview is not supported for this file type' });
      }
      return sendPreview(reply, await preview(() => poster(asset, user.canAccessSourceFiles)));
    } catch (error) {
      return libraryError(reply, error);
    }
  });

  server.get<{ Params: { id: string }; Querystring: { versionId: string; view?: 'front' | 'bottom' | 'top' | 'back' } }>(
    '/catalog/assets/:id/print-preview', { preHandler: auth.authenticate, schema: { params: idParams, querystring: {
      type: 'object', additionalProperties: false, required: ['versionId'],
      properties: { versionId: { type: 'string', pattern: uuid }, view: { type: 'string', enum: ['front', 'bottom', 'top', 'back'] } },
    } } }, async (request, reply) => {
      const { versionId, view } = request.query;
      const asset = await assetById(pool, request.params.id, auth.currentUser(request));
      if (!asset || asset.missing_at || asset.current_version_id !== versionId || asset.retired_at ||
          asset.kind !== 'mesh' || !['.stl', '.3mf'].includes(asset.extension.toLowerCase())) {
        return reply.code(410).send({ error: 'This model changed. Refresh the project.' });
      }
      reply.header('Cache-Control', 'private, no-store');
      try {
        const result = await preview(async () => {
          const { handle, stats } = await openLibraryFile(managedRoot(), asset.relative_path);
          try {
            if (stats.size !== Number(asset.size_bytes) || Math.abs(stats.mtimeMs - Number(asset.mtime_ms)) > 1) {
              throw new ManagedFileChangedError('The model changed. Refresh the project.');
            }
            return await cached(`print-mask:${versionId}:${view ?? 'auto'}`, handle, stats, async () => {
              const stl = asset.extension.toLowerCase() === '.stl';
              if (!stl && !options.read3mfGeometry) throw new InvalidMeshError('3MF previews are unavailable.');
              const mesh = stl ? await readStlGeometry(handle, stats.size, true) : await options.read3mfGeometry!(handle, true);
              if (mesh.sampled) throw new InvalidMeshError('Use the original preview for this large model.');
              const palette = remember(versionId, mesh.colors);
              const slots = mesh.colors?.slots ?? Array<number>(mesh.triangles.length).fill(0);
              const bounds = palette.map(() => ({ low: Infinity, high: -Infinity }));
              mesh.triangles.forEach((triangle, i) => {
                const range = bounds[slots[i]];
                for (const point of triangle) {
                  range.low = Math.min(range.low, point[2]);
                  range.high = Math.max(range.high, point[2]);
                }
              });
              const low = Math.min(...bounds.map(r => r.low)), high = Math.max(...bounds.map(r => r.high));
              const inlay = high > low && bounds.some(r => r.low <= low + .01 * (high - low) && r.high <= low + .15 * (high - low));
              const angle = view ?? (inlay ? 'bottom' : 'front');
              const mask = await renderColorMask(mesh.triangles, slots, angle);
              return { bytes: Buffer.from(JSON.stringify({ view: angle, palette: palette.map(({ hex, material, suggested }, i) =>
                ({ hex, material, suggested: stl || suggested, label: `Color ${i + 1}` })), approximate: mesh.colors?.approximate,
                mask: mask.toString('base64') })), mimeType: 'application/json' };
            });
          } finally { await handle.close(); }
        });
        return reply.type(result.mimeType).send(result.bytes);
      } catch (error) { return libraryError(reply, error); }
    });

  server.get<{ Params: { id: string } }>('/catalog/assets/:id/geometry', {
    preHandler: auth.sourceFilesOnly, schema: { params: idParams },
  }, async (request, reply) => {
    const asset = await assetById(pool, request.params.id, auth.currentUser(request));
    if (!asset) return reply.code(404).send({ error: 'Asset not found' });
    if (asset.missing_at || !asset.current_version_id) {
      return reply.code(410).send({ error: 'Mesh source is unavailable' });
    }
    const extension = asset.extension.toLowerCase();
    if (asset.kind !== 'mesh' || !['.stl', '.3mf'].includes(extension)) {
      return reply.code(415).send({ error: 'Interactive preview supports STL and 3MF meshes' });
    }
    if (extension === '.3mf' && !options.read3mfGeometry) {
      return reply.code(415).send({ error: '3MF geometry preview is unavailable' });
    }
    try {
      return await preview(async () => {
        const { handle, stats } = await openLibraryFile(managedRoot(), asset.relative_path);
        try {
          if (stats.size !== Number(asset.size_bytes) || Math.abs(stats.mtimeMs - Number(asset.mtime_ms)) > 1) {
            return reply.code(409).send({ error: 'Managed mesh changed; inspect storage before previewing' });
          }
          const mesh = meshResponse(request, reply);
          const result = await cached(`${mesh.variant}:${asset.id}:${asset.current_version_id}`,
            handle, stats, async () => {
              const geometry: Awaited<ReturnType<GeometryReader>> = extension === '.3mf'
                ? await options.read3mfGeometry!(handle, mesh.colored)
                : await readStlGeometry(handle, stats.size, mesh.colored);
              if (mesh.colored) remember(asset.current_version_id!, geometry.colors);
              return mesh.encode(geometry);
            });
          return mesh.send(result);
        } finally {
          await handle.close();
        }
      });
    } catch (error) {
      return libraryError(reply, error);
    }
  });

  server.get<{ Params: { id: string } }>('/catalog/projects/:id/preview', {
    preHandler: auth.authenticate, schema: { params: projectParams },
  }, async (request, reply) => {
    const user = auth.currentUser(request);
    try {
      const image = await projectPoster(request.params.id, user, asset => preview(() => poster(asset, user.canAccessSourceFiles)));
      if (image) return sendPreview(reply, image);
      const project = await projectById(pool, request.params.id);
      if (!project) return reply.code(404).send({ error: 'Project not found' });
      return reply.code(404).send({ error: 'No preview is available' });
    } catch (error) {
      return libraryError(reply, error);
    }
  });

  // Validate request slots from the pinned file, even after a restart or cache eviction.
  return async (client: Pick<Pool, 'query'>, assetId: string, versionId: string, projectId: string) => {
    const asset = await assetById(client, assetId);
    if (!asset || asset.project_id !== projectId || asset.current_version_id !== versionId || asset.missing_at ||
        asset.kind !== 'mesh') return;
    const stl = asset.extension.toLowerCase() === '.stl';
    if (!stl && (asset.extension.toLowerCase() !== '.3mf' || !options.read3mfGeometry)) return;
    const hit = palettes.get(versionId);
    if (hit) return hit;
    return preview(async () => {
      const handle = await openManagedFile(managedRoot(), asset);
      try {
        const mesh = stl ? await readStlGeometry(handle, Number(asset.size_bytes), true) : await options.read3mfGeometry!(handle, true);
        return remember(versionId, mesh.colors);
      }
      finally { await handle.close(); }
    });
  };
}
