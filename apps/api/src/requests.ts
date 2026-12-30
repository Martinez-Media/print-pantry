import { randomUUID } from 'node:crypto';
import { transaction } from '@print-pantry/db';
import { fileVariant } from './files.js';
import { isProjectId, maxModelColors, projectIdPattern, type ModelColor, type RequestedColor } from '@print-pantry/contracts';
import type { registerCatalog } from './catalog.js';
import type { FastifyInstance } from 'fastify';
import type { PoolClient } from 'pg';
import type {
  PrintRequestAction, PrintRequestDetail, PrintRequestEvent, PrintRequestFile,
  OperatorWork, RequesterWork, PrintAttempt, Printer, PrintRequestQueue, PrintRequestStatus, PrintRequestSummary, PrintSwatch, SubmitPrintRequest,
} from '@print-pantry/contracts';
import type { createAuth, User } from './auth.js';
import { type Pool, type Connection, RequestError, choiceVersionSchema, errorReply, fileAccess, idParams, idSchema, noteSchema,
  detailSchema, lockSubmission, mutateQueue, normalizeIntent, preferenceSchema, quantitySchema, readQueue, recordProjectSubmission,
  revisionSchema, selectionSchema, swatchFor, text, uuid,
  withQueueMutation } from './print-core.js';
import { assertUnchanged, eligibleType, normalizedSelection, optionFor, preflight, projectName, requestFiles, selectionFiles } from './print-files.js';
import { availablePrinter, registerPrintSettings, settings } from './print-settings.js';
import { receipts, registerFulfillments, submissions } from './fulfillments.js';
import { registerScad } from './scad.js';
import { singleColor } from './mesh-response.js';

type Client = PoolClient;
type Auth = ReturnType<typeof createAuth>;
type RequestRow = {
  customization: PrintRequestSummary['customization'];
  detail: PrintRequestSummary['detail'];
  id: string; project_id: string; project_name: string; requester_id: string;
  username: string; role: User['role']; status: PrintRequestStatus; quantity: number;
  material: string | null; color: string | null; notes: string | null;
  preference: PrintRequestSummary['preference']; swatch: PrintSwatch | null;
  option_name: string | null; variant_note: string | null; submission_id: string | null;
  profile_id: string | null; printer: Printer | null;
  active_attempt_id: string | null;
  queue_position: number | null; created_at: Date; updated_at: Date;
};
type FileRow = {
  colors: RequestedColor[];
  storage_kind: 'legacy' | 'managed';
  project_storage_kind: 'legacy' | 'managed';
  request_id: string; asset_id: string; version_id: string; name: string; count: number;
  relative_path: string; file_type: PrintRequestFile['fileType']; extension: string;
  size_bytes: string; content_hash: string; project_missing: boolean;
  asset_missing: boolean; version_missing: boolean; current_version_id: string | null;
};
type HistoryRow = {
  id: string; actor_id: string; username: string; role: User['role'];
  action: PrintRequestEvent['action']; from_status: PrintRequestStatus | null;
  to_status: PrintRequestStatus | null; from_position: number | null;
  to_position: number | null; note: string | null; created_at: Date;
};
type QueueState = { revision: number; selected_next_id: string | null };

async function history(
  client: Connection, requestId: string, actorId: string, action: PrintRequestEvent['action'],
  fromStatus: PrintRequestStatus | null, toStatus: PrintRequestStatus | null,
  fromPosition: number | null, toPosition: number | null, note: string | null = null,
) {
  await client.query(
    `INSERT INTO print_request_history
      (id, request_id, actor_id, action, from_status, to_status, from_position, to_position, note, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,clock_timestamp())`,
    [randomUUID(), requestId, actorId, action, fromStatus, toStatus, fromPosition, toPosition, note],
  );
}

const requestQuery = `SELECT r.*, u.username, u.role, s.profile_id, attempt.id AS active_attempt_id
  FROM print_requests r JOIN users u ON u.id = r.requester_id
  LEFT JOIN print_attempts attempt ON attempt.request_id=r.id AND attempt.status='printing'
  LEFT JOIN import_submissions s ON s.id = r.submission_id`;
type RequestFilter = { scope?: 'active' | 'history'; page?: number; pageSize?: number };
const historyStatuses = ['completed', 'declined', 'canceled'];
const pageProperties = {
  page: { type: 'integer', minimum: 1, maximum: 1000000 }, pageSize: { type: 'integer', minimum: 1, maximum: 50 },
} as const;

async function requestHistory(client: Connection, user: User, { page = 1, pageSize = 20 }: RequestFilter) {
  const rows = await requestRows(client, user, undefined, { scope: 'history', page, pageSize });
  const count = await client.query<{ total: number }>(
    `SELECT count(*)::int AS total FROM print_requests WHERE status = ANY($1)
      AND ($2::uuid IS NULL OR requester_id=$2)`, [historyStatuses, user.role === 'operator' ? null : user.id],
  );
  return { items: await summaries(client, rows, user), page, pageSize, total: count.rows[0].total };
}

async function personalHistory(client: Connection, user: User, { page = 1, pageSize = 20 }: RequestFilter) {
  // Page both kinds of finished prints together before loading any file snapshots.
  const rows = await client.query<{ request_ids: string[]; submission_ids: string[]; total: number }>(
    `WITH finished AS (
       SELECT id, created_at, true AS confirmed FROM print_requests WHERE requester_id=$1 AND status=ANY($2)
       UNION ALL
       SELECT s.id, s.created_at, false FROM import_submissions s
       LEFT JOIN import_requests i ON i.id=s.request_id
       WHERE s.requester_id=$1 AND s.print IS NOT NULL AND (s.withdrawn_at IS NOT NULL OR i.status IN ('declined','canceled'))
         AND NOT EXISTS (SELECT FROM print_requests p WHERE p.submission_id=s.id)
     ), slice AS (SELECT * FROM finished ORDER BY created_at DESC, id DESC LIMIT $3 OFFSET $4)
     SELECT ARRAY(SELECT id FROM slice WHERE confirmed) AS request_ids,
            ARRAY(SELECT id FROM slice WHERE NOT confirmed) AS submission_ids,
            (SELECT count(*)::int FROM finished) AS total`,
    [user.id, historyStatuses, pageSize, (page - 1) * pageSize],
  );
  const { request_ids, submission_ids, total } = rows.rows[0];
  const jobs = await client.query<RequestRow>(
    `${requestQuery} WHERE r.id=ANY($1::uuid[]) AND r.requester_id=$2 ORDER BY r.created_at DESC, r.id DESC`,
    [request_ids, user.id],
  );
  const outstanding = await receipts(client, user, submission_ids);
  const closed = new Set(submission_ids);
  return {
    history: { items: await summaries(client, jobs.rows, user), page, pageSize, total },
    waiting: outstanding.filter(item => !closed.has(item.id)),
    closed: outstanding.filter(item => closed.has(item.id)),
  };
}

async function requestRows(client: Connection, user: User, id?: string, filter: RequestFilter = {}): Promise<RequestRow[]> {
  const { scope, page = 1, pageSize = 20 } = filter;
  const result = await client.query<RequestRow>(
    `${requestQuery}
     WHERE ($1::uuid IS NULL OR r.id = $1)
       AND ($2::uuid IS NULL OR r.requester_id = $2)
       AND ($3::boolean IS NULL OR (r.status = ANY($4)) = $3)
     ORDER BY r.created_at DESC, r.id DESC LIMIT $5 OFFSET $6`,
    [id ?? null, user.role === 'operator' ? null : user.id, scope ? scope === 'history' : null,
      historyStatuses, scope === 'history' ? pageSize : null, scope === 'history' ? (page - 1) * pageSize : 0],
  );
  return result.rows;
}

async function fileRows(client: Connection, ids: string[]): Promise<Map<string, PrintRequestFile[]>> {
  if (!ids.length) return new Map();
  const result = await client.query<FileRow>(
    `SELECT f.request_id, f.asset_id, f.version_id, f.name, f.relative_path, f.count, f.colors,
            f.file_type, f.extension, f.size_bytes, f.content_hash,
            (p.missing_at IS NOT NULL) AS project_missing,
            (a.missing_at IS NOT NULL OR a.project_id <> r.project_id) AS asset_missing,
            (v.missing_at IS NOT NULL OR v.asset_id <> a.id) AS version_missing,
            a.current_version_id, a.storage_kind, p.storage_kind AS project_storage_kind
     FROM print_request_files f
     JOIN print_requests r ON r.id = f.request_id
     JOIN projects p ON p.id = r.project_id
     JOIN assets a ON a.id = f.asset_id
     JOIN asset_versions v ON v.id = f.version_id
     WHERE f.request_id = ANY($1::uuid[])
     ORDER BY f.name, f.id`,
    [ids],
  );
  const files = new Map<string, PrintRequestFile[]>();
  for (const row of result.rows) {
    const unavailableReason = !eligibleType(row.file_type) ? 'not_printable'
      : row.storage_kind !== 'managed' || row.project_storage_kind !== 'managed' ? 'migration_required'
      : row.project_missing ? 'project_missing'
      : row.asset_missing ? 'asset_missing'
      : row.current_version_id && row.current_version_id !== row.version_id ? 'version_not_current'
      : row.version_missing ? 'version_missing'
      : row.current_version_id !== row.version_id ? 'version_not_current'
      : null;
    const item: PrintRequestFile = {
      assetId: row.asset_id, versionId: row.version_id, name: row.name, count: row.count,
      ...(row.colors.length && { colors: row.colors }),
      relativePath: row.relative_path, variant: fileVariant(row.relative_path),
      fileType: row.file_type, extension: row.extension, size: Number(row.size_bytes),
      contentHash: row.content_hash, available: unavailableReason === null,
      unavailableReason,
      downloadUrl: unavailableReason ? null
        : `/api/catalog/assets/${row.asset_id}/download?versionId=${row.version_id}`,
    };
    const list = files.get(row.request_id) ?? [];
    list.push(item);
    files.set(row.request_id, list);
  }
  return files;
}

async function summaries(client: Connection, rows: RequestRow[], user: User): Promise<PrintRequestSummary[]> {
  const files = await fileRows(client, rows.map((row) => row.id));
  return rows.map((row) => ({
    id: row.id, activeAttemptId: row.active_attempt_id, projectId: row.project_id, projectName: row.project_name,
    requester: { id: row.requester_id, username: row.username, role: row.role },
    status: row.status, quantity: row.quantity, material: row.material,
    preference: row.preference, swatch: row.swatch, optionName: row.option_name,
    ...(row.customization && { customization: { name: row.customization.name, values: row.customization.values } }),
    submissionId: row.submission_id, profileId: row.profile_id, printer: row.printer,
    variantNote: fileAccess(user) ? row.variant_note : null,
    detail: row.detail, color: row.color, notes: row.notes, selected: fileAccess(user) ? files.get(row.id) ?? [] : [],
    ...(!fileAccess(user) && { requestedColors: files.get(row.id)?.flatMap(file => (file.colors ?? []).map(c => ({
      label: `Color ${c.slot + 1}`, hex: c.hex, special: !c.swatch && !c.keepOriginal,
    }))) }),
    queuePosition: row.queue_position, createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  }));
}

export async function detail(client: Connection, user: User, id: string): Promise<PrintRequestDetail> {
  const rows = await requestRows(client, user, id);
  if (!rows.length) throw new RequestError(404, 'Request not found');
  const [summary] = await summaries(client, rows, user);
  const attempts = await client.query<PrintAttempt>(
    `SELECT id, printer, status, started_at AS "startedAt", ended_at AS "endedAt",
            CASE WHEN $2 THEN reason END AS reason FROM print_attempts WHERE request_id=$1 ORDER BY started_at,id`,
    [id, fileAccess(user)],
  );
  const result = await client.query<HistoryRow>(
    `SELECT h.id, h.actor_id, u.username, u.role, h.action, h.from_status, h.to_status,
            h.from_position, h.to_position, h.note, h.created_at
     FROM print_request_history h JOIN users u ON u.id = h.actor_id
     WHERE h.request_id = $1 ORDER BY h.created_at, h.id`,
    [id],
  );
  return {
    ...summary, attempts: attempts.rows,
    history: result.rows.map((row) => ({
      id: row.id, actor: { id: row.actor_id, username: row.username, role: row.role },
      action: row.action, fromStatus: row.from_status, toStatus: row.to_status,
      fromPosition: row.from_position, toPosition: row.to_position,
      note: fileAccess(user) ? row.note : null, createdAt: row.created_at.toISOString(),
    })),
  };
}

async function queued(client: Connection): Promise<{ id: string; position: number }[]> {
  const result = await client.query<{ id: string; position: number }>(
    "SELECT id, queue_position AS position FROM print_requests WHERE status = 'queued' ORDER BY queue_position, id",
  );
  return result.rows;
}

async function reorder(client: Connection, orderedIds: string[], actorId: string) {
  const before = await queued(client);
  const old = new Map(before.map((row) => [row.id, row.position]));
  for (const [index, id] of orderedIds.entries()) {
    const position = index + 1;
    if (old.get(id) === position) continue;
    await client.query('UPDATE print_requests SET queue_position = $2, updated_at = now() WHERE id = $1', [id, position]);
    await history(client, id, actorId, 'reorder', 'queued', 'queued', old.get(id) ?? null, position);
  }
}

async function queueView(client: Connection, operator: User): Promise<PrintRequestQueue> {
  const state = await client.query<QueueState>('SELECT revision, selected_next_id FROM request_queue_state WHERE id = 1');
  if (!state.rows[0]) throw new Error('Request queue state is missing; apply database migrations');
  const rows = await client.query<RequestRow>(
    `${requestQuery} WHERE r.status = 'queued' ORDER BY r.queue_position, r.id`,
  );
  return { revision: state.rows[0].revision, selectedNextId: state.rows[0].selected_next_id,
    items: await summaries(client, rows.rows, operator) };
}

function directConfirmation(input: SubmitPrintRequest, legacy = false) {
  return {
    kind: 'direct', projectId: input.projectId, quantity: input.quantity,
    ...(input.previewId && { previewId: input.previewId }),
    ...(input.detail && { detail: input.detail }), ...(input.model && { model: input.model }),
    ...(input.modelColors && { modelColors: legacy ? input.modelColors : input.modelColors.map(c =>
      c.kind === 'custom' ? { ...c, hex: c.hex.toUpperCase() } : c)
      .sort((a, b) => a.versionId.localeCompare(b.versionId) || a.slot - b.slot) }),
    selected: input.selected ? normalizedSelection(input.selected) : null,
    optionId: input.optionId?.toLowerCase() ?? null, optionVersion: input.optionVersion, variantNote: text(input.variantNote),
    preference: input.preference ? normalizeIntent({ ...input, preference: input.preference }).preference : null,
    material: text(input.material), color: text(input.color), notes: text(input.notes),
  };
}

type PaletteReader = ReturnType<typeof registerCatalog>;
const modelColorsSchema = {
  type: 'array', minItems: 1, maxItems: maxModelColors, items: {
    type: 'object', additionalProperties: false, required: ['assetId', 'versionId', 'slot', 'kind'],
    properties: {
      assetId: idSchema, versionId: idSchema, slot: { type: 'integer', minimum: 0, maximum: maxModelColors - 1 },
      kind: { type: 'string', enum: ['swatch', 'custom', 'original'] }, swatchId: idSchema, swatchVersion: choiceVersionSchema,
      hex: { type: 'string', pattern: '^#[0-9a-fA-F]{6}$' },
    },
    oneOf: [
      { properties: { kind: { const: 'original' } }, maxProperties: 4 },
      { properties: { kind: { const: 'custom' } }, required: ['hex'], maxProperties: 5 },
      { properties: { kind: { const: 'swatch' } }, required: ['swatchId', 'swatchVersion'], maxProperties: 6 },
    ],
  },
} as const;

type PinPreview = ReturnType<typeof registerScad>;
async function submitDirect(pool: Pool, user: User, input: SubmitPrintRequest, readPalette: PaletteReader, pin: PinPreview) {
  return transaction(pool, async client => {
    if (input.submissionKey) {
      // Serialize across all three submission routes before touching the queue.
      // Replays must not re-resolve a changed option or advance the queue revision.
      await lockSubmission(client, user.id, input.submissionKey);
      const [previous] = (await client.query<{ id: string | null; same: boolean; revision: number }>(
        `SELECT r.id, r.confirmation IN ($3::jsonb, $4::jsonb) AS same, q.revision
         FROM import_submissions s LEFT JOIN print_requests r ON r.submission_id=s.id
         CROSS JOIN request_queue_state q
         WHERE s.requester_id=$1 AND s.submission_key=$2 AND q.id=1 FOR SHARE OF q`,
        [user.id, input.submissionKey, directConfirmation(input), directConfirmation(input, true)],
      )).rows;
      if (previous) {
        if (!previous.id || !previous.same) throw new RequestError(409, 'Submission key already used for different content');
        return { request: await detail(client, user, previous.id), revision: previous.revision, created: false };
      }
    }
    // Decode cold previews before acquiring the shared queue lock. Recheck
    // version membership and swatches inside the mutation.
    const palettes = new Map<string, ModelColor[]>();
    for (const choice of input.modelColors ?? []) {
      if (input.previewId) {
        if (choice.assetId !== input.previewId || choice.versionId !== input.previewId || choice.slot !== 0 || choice.kind === 'original') {
          throw new RequestError(400, 'Choose a color for the current preview.');
        }
        palettes.set(input.previewId, [singleColor]);
        continue;
      }
      if (palettes.has(choice.versionId)) continue;
      const palette = await readPalette(client, choice.assetId, choice.versionId, input.projectId);
      if (!palette) throw new RequestError(409, 'Model colors changed. Refresh the project.', undefined, 'file_unavailable');
      palettes.set(choice.versionId, palette);
    }
    const { value, revision } = await mutateQueue(client, undefined, async tx => {
      if (input.previewId) {
        if ((input.modelColors?.length ?? 0) > 1) throw new RequestError(400, 'Choose one color per generated part.');
        await swatchFor(tx, input.preference);
        const color = input.modelColors?.[0];
        if (color?.kind === 'swatch') await swatchFor(tx, color);
      }
      const generated = input.previewId ? await pin(tx, user, input.projectId, input.previewId) : undefined;
      try { return await createRequest(tx, user, input, undefined, palettes, generated); }
      catch (error) {
        await generated?.rollback?.();
        throw error;
      }
    });
    return { request: value, revision, created: true };
  });
}

export async function createRequest(
  client: Client, user: User, input: SubmitPrintRequest,
  fulfillment?: { id: string; requesterId: string; swatch: PrintSwatch | null; confirmation: object;
    files: Awaited<ReturnType<typeof selectionFiles>> },
  palettes?: Map<string, ModelColor[]>,
  generated?: Awaited<ReturnType<PinPreview>>,
) {
  const name = await projectName(client, input.projectId, true);
  const option = await optionFor(client, input);
  const selected = generated ? [generated] : input.model ? [{ assetId: input.model.id, versionId: input.model.printVersion }] : input.selected ?? option?.selected;
  if (!selected) throw new RequestError(400, 'Choose exact files or a named option');
  const files = await selectionFiles(client, input.projectId, selected, true, !!generated);
  if (input.model && files.some(f => f.kind !== 'mesh' || !['.3mf', '.stl'].includes(f.extension.toLowerCase()))) {
    throw new RequestError(400, 'Choose a printable model.');
  }
  if (fulfillment) assertUnchanged(fulfillment.files, files);
  const colors = new Map<string, RequestedColor[]>();
  for (const choice of input.modelColors ?? []) {
    const part = palettes?.get(choice.versionId)?.[choice.slot];
    const { assetId, versionId } = generated ?? choice;
    const mapped = colors.get(assetId) ?? [];
    if (!part || !files.some(file => file.id === assetId && file.version_id === versionId) ||
        mapped.some(item => item.slot === choice.slot)) {
      throw new RequestError(400, 'Choose each color once for a selected model and version.');
    }
    const stock = choice.kind === 'swatch' ? await swatchFor(client, choice) : null;
    const hex = choice.kind === 'original' ? part.hex : choice.kind === 'custom' ? choice.hex.toUpperCase() : stock?.hex;
    if (!hex) throw new RequestError(409, 'Choose an available model color.');
    mapped.push({ slot: choice.slot, label: part.label, original: part.hex, swatch: stock, hex,
      ...(choice.kind === 'original' && { keepOriginal: true }) });
    colors.set(assetId, mapped);
  }
  const swatch = fulfillment ? fulfillment.swatch : await swatchFor(client, input.preference);
  let submissionId = fulfillment?.id;
  let confirmation = fulfillment?.confirmation;
  if (!fulfillment && input.submissionKey) {
    submissionId = await recordProjectSubmission(client, user.id, input.projectId, input.submissionKey, text(input.notes), {
      ...normalizeIntent({ ...input, preference: input.preference ?? { kind: 'operator' } }), swatch,
    });
    confirmation = directConfirmation(input);
  }
  const id = randomUUID();
  await client.query(
    `INSERT INTO print_requests
       (id, project_id, project_name, requester_id, status, quantity, material, color, notes, preference,
        swatch, variant_note, option_name, submission_id, confirmation, detail, customization)
     VALUES ($1,$2,$3,$4,'requested',$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
    [id, input.projectId, name, fulfillment?.requesterId ?? user.id, input.quantity,
      swatch?.material ?? text(input.material), swatch?.color ?? text(input.color), text(input.notes),
      input.preference ?? null, swatch, text(input.variantNote) ?? option?.variantNote ?? null,
      option?.name ?? (input.model ? files[0].name.replace(/\.(stl|3mf)$/i, '') : null), submissionId ?? null, confirmation ?? null,
      input.detail ?? 'operator', generated?.customization ?? null],
  );
  for (const file of files) {
    await client.query(
      `INSERT INTO print_request_files
        (id, request_id, asset_id, version_id, name, relative_path, file_type, extension, size_bytes, content_hash, count, colors)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [randomUUID(), id, file.id, file.version_id, file.name,
        file.project_relative_path, file.kind, file.extension, file.size_bytes, file.content_hash, file.count,
        JSON.stringify(colors.get(file.id) ?? [])],
    );
  }
  await history(client, id, user.id, 'submit', null, 'requested', null, null);
  return detail(client, user, id);
}

const transitions: Record<PrintRequestAction, { from: PrintRequestStatus[]; to: PrintRequestStatus }> = {
  approve: { from: ['requested'], to: 'queued' },
  decline: { from: ['requested', 'failed', 'queued'], to: 'declined' },
  assign: { from: ['queued'], to: 'queued' },
  start: { from: ['queued'], to: 'printing' },
  fail: { from: ['printing'], to: 'failed' },
  retry: { from: ['failed'], to: 'queued' },
  complete: { from: ['printing'], to: 'completed' },
  cancel: { from: ['requested', 'queued', 'failed'], to: 'canceled' },
};

export function registerRequests(server: FastifyInstance, pool: Pool, auth: Auth, readPalette: PaletteReader, root?: string) {
  const pin = registerScad(server, pool, auth, root);
  registerPrintSettings(server, pool, auth, root);
  registerFulfillments(server, pool, auth, root, createRequest, detail);
  server.post<{ Body: SubmitPrintRequest }>('/requests', {
    preHandler: auth.authenticate,
    schema: { body: {
      type: 'object', additionalProperties: false, required: ['projectId', 'quantity'],
      properties: {
        projectId: { type: 'string', pattern: projectIdPattern }, submissionKey: idSchema,
        selected: selectionSchema, optionId: idSchema, optionVersion: choiceVersionSchema, variantNote: noteSchema,
        preference: preferenceSchema, quantity: quantitySchema,
        modelColors: modelColorsSchema, detail: detailSchema, previewId: idSchema,
        model: { type: 'object', additionalProperties: false, required: ['id', 'printVersion'],
          properties: { id: idSchema, printVersion: idSchema } },
        material: { type: ['string', 'null'], minLength: 1, maxLength: 100 },
        color: { type: ['string', 'null'], minLength: 1, maxLength: 100 },
        notes: noteSchema,
      },
    } },
  }, async (request, reply) => {
    const input = request.body;
    const user = auth.currentUser(request);
    if (!isProjectId(input.projectId)) return reply.code(400).send({ error: 'Invalid project ID' });
    if (input.previewId && (input.model || input.selected || input.optionId || input.optionVersion || !input.submissionKey)) {
      return reply.code(400).send({ error: 'Use only the generated preview and a submission key.' });
    }
    if (!input.previewId && !fileAccess(user) && (input.selected || (!input.model && !input.optionId) ||
      (!input.model && input.modelColors && !input.optionVersion))) {
      return reply.code(403).send({ error: 'Choose a named print option or ask the operator to select files' });
    }
    if (input.model && (input.selected || input.optionId || input.optionVersion)) {
      return reply.code(400).send({ error: 'Choose a model or a print option, not both.' });
    }
    if (input.preference && (input.material || input.color)) {
      return reply.code(400).send({ error: 'Choose one print preference instead of entering material or color' });
    }
    if ([input.material, input.color].some((value) => value !== null && value !== undefined && !value.trim())) {
      return reply.code(400).send({ error: 'Material and color must not be blank' });
    }
    try {
      const { created, ...result } = await submitDirect(pool, user, input, readPalette, pin);
      return reply.code(created ? 201 : 200).send(result);
    } catch (error) {
      return errorReply(reply, error);
    }
  });

  server.get<{ Querystring: RequestFilter }>('/requests', { preHandler: auth.authenticate,
    schema: { querystring: { type: 'object', properties: {
      scope: { type: 'string', enum: ['active', 'history'] },
      ...pageProperties,
    } } },
  }, async (request) => {
    const user = auth.currentUser(request);
    return readQueue(pool, async (client) => {
      const { scope } = request.query;
      if (scope === 'history') return requestHistory(client, user, request.query);
      const items = await summaries(client, await requestRows(client, user, undefined, request.query), user);
      if (!scope) return { items };
      return { items, page: 1, pageSize: items.length, total: items.length };
    });
  });

  server.get<{ Querystring: Pick<RequestFilter, 'page' | 'pageSize'> }>('/requests/mine', {
    preHandler: auth.authenticate,
    schema: { querystring: { type: 'object', additionalProperties: false, properties: pageProperties } },
  }, async (request, reply) => {
    const user = auth.currentUser(request);
    if (user.role !== 'requester') return reply.code(403).send({ error: 'Use the operator queue' });
    return readQueue(pool, async (client): Promise<RequesterWork> => {
      return {
        active: await summaries(client, await requestRows(client, user, undefined, { scope: 'active' }), user),
        ...await personalHistory(client, user, request.query),
        pending: await submissions(client, user),
      };
    });
  });

  server.get<{ Params: { id: string } }>('/requests/:id', {
    preHandler: auth.authenticate, schema: { params: idParams },
  }, async (request, reply) => {
    try {
      return { request: await readQueue(pool, (client) =>
        detail(client, auth.currentUser(request), request.params.id)) };
    } catch (error) {
      return errorReply(reply, error);
    }
  });

  server.get('/requests/queue', { preHandler: auth.operatorOnly }, async (request) =>
    readQueue(pool, (client) => queueView(client, auth.currentUser(request))));

  // Attempt identity, operator decisions and the queue revision must describe
  // one snapshot, even if another operator starts a retry during the read.
  server.get('/requests/work', { preHandler: auth.operatorOnly }, async (request): Promise<OperatorWork> =>
    readQueue(pool, async client => {
      const user = auth.currentUser(request);
      const rows = await requestRows(client, user, undefined, { scope: 'active' });
      const { selected_next_id } = (await client.query<QueueState>(
        'SELECT selected_next_id FROM request_queue_state WHERE id=1',
      )).rows[0];
      return {
        requests: await summaries(client, rows, user),
        selectedNextId: selected_next_id,
        pending: await submissions(client, user),
        settings: await settings(client, true),
      };
    }));

  server.patch<{ Params: { id: string }; Body: {
    action: PrintRequestAction; note?: string | null; expectedRevision?: number; printerId?: string | null; attemptId?: string;
  } }>('/requests/:id', {
    preHandler: auth.authenticate,
    schema: {
      params: idParams,
      body: { type: 'object', additionalProperties: false, required: ['action'], properties: {
        action: { type: 'string', enum: Object.keys(transitions) },
        printerId: { type: ['string', 'null'], pattern: uuid },
        note: noteSchema, expectedRevision: revisionSchema, attemptId: idSchema,
      } },
    },
  }, async (request, reply) => {
    const user = auth.currentUser(request);
    const { action, expectedRevision, printerId, attemptId } = request.body;
    const note = text(request.body.note);
    if (action !== 'cancel' && user.role !== 'operator') {
      return reply.code(403).send({ error: 'Operator access required' });
    }
    const endsAttempt = action === 'fail' || action === 'complete';
    if (endsAttempt !== (attemptId !== undefined) || (endsAttempt && expectedRevision === undefined)) {
      return reply.code(400).send({ error: 'Only fail and complete require the active attempt ID and queue revision' });
    }
    if ((action === 'assign' && printerId === undefined) ||
      (printerId !== undefined && action !== 'start' && action !== 'assign') ||
      (expectedRevision === undefined && (printerId !== undefined || action === 'retry'))) {
      return reply.code(400).send({ error: 'Use the current queue revision and provide a printer only for assignment or start' });
    }
    if (action === 'fail' && !note) return reply.code(400).send({ error: 'Provide a failure reason' });
    try {
      const checked = ['approve', 'start', 'retry'].includes(action)
        ? await readQueue(pool, async (client) => {
          const state = (await client.query<QueueState>('SELECT revision, selected_next_id FROM request_queue_state WHERE id=1')).rows[0];
          if (expectedRevision !== undefined && state.revision !== expectedRevision) {
            throw new RequestError(409, 'Queue changed; refresh before retrying', state.revision);
          }
          return { revision: state.revision, selection: await requestFiles(client, request.params.id, false) };
        }) : null;
      if (checked) await preflight(root, checked.selection.files);
      const guard = expectedRevision ?? (action === 'start' ? checked?.revision : undefined);
      const { value, revision } = await withQueueMutation(pool, guard, async (client, state) => {
        const result = await client.query<Pick<RequestRow, 'requester_id' | 'status' | 'queue_position' | 'printer'>>(
          'SELECT requester_id, status, queue_position, printer FROM print_requests WHERE id = $1 FOR UPDATE',
          [request.params.id],
        );
        const row = result.rows[0];
        if (!row) throw new RequestError(404, 'Request not found');
        if (action === 'cancel' && row.requester_id !== user.id) {
          if (user.role !== 'operator') throw new RequestError(404, 'Request not found');
          throw new RequestError(403, 'Only the person who requested this print can cancel it');
        }
        const transition = transitions[action];
        if (!transition.from.includes(row.status)) {
          throw new RequestError(409, `Cannot ${action} a ${row.status} request; refresh its status`, state.revision);
        }
        if (action === 'decline' && row.status === 'queued') {
          const files = (await fileRows(client, [request.params.id])).get(request.params.id);
          if (!files?.some((file) => file.unavailableReason === 'not_printable')) {
            throw new RequestError(409, 'Only legacy non-printable selections can be declined after approval', state.revision);
          }
        }
        if (action === 'start' && state.selected_next_id !== request.params.id) {
          throw new RequestError(409, 'Select this queued request as next before starting it', state.revision);
        }
        if (checked) assertUnchanged(checked.selection, await requestFiles(client, request.params.id, true));
        const leavingQueue = row.status === 'queued' && action !== 'assign';
        const before = leavingQueue ? await queued(client) : [];
        const position = action === 'assign' ? row.queue_position
          : transition.to === 'queued' ? (await queued(client)).length + 1 : null;
        let printer = row.printer;
        if (action === 'approve' && !printer) {
          const { rows } = await client.query<Printer>('SELECT * FROM printers WHERE available LIMIT 2');
          if (rows.length === 1) printer = rows[0];
        }
        if (action === 'retry' && printer) {
          const existing = await client.query('SELECT 1 FROM printers WHERE id=$1', [printer.id]);
          if (!existing.rowCount) printer = null;
        }
        if (action === 'start' || action === 'assign') {
          printer = await availablePrinter(client, printerId === undefined ? row.printer?.id ?? null : printerId);
        }
        if (action === 'start') {
          const attempt = await client.query(
            `INSERT INTO print_attempts (request_id, printer_id, printer, status)
             VALUES ($1,$2,$3,'printing') ON CONFLICT DO NOTHING`,
            [request.params.id, printer?.id ?? null, printer],
          );
          if (!attempt.rowCount) throw new RequestError(409, 'Printer or request already has a running attempt');
        } else if (endsAttempt) {
          const attempt = await client.query(
            `UPDATE print_attempts SET status=$2, ended_at=clock_timestamp(), reason=$3
             WHERE request_id=$1 AND status='printing' AND id=$4`,
            [request.params.id, transition.to, action === 'fail' ? note : null, attemptId],
          );
          if (!attempt.rowCount) throw new RequestError(409, 'Print attempt changed; review the current attempt', state.revision);
        }
        await client.query(
          `UPDATE print_requests SET status = $2, queue_position = $3, printer=$4, updated_at = now() WHERE id = $1`,
          [request.params.id, transition.to, position, printer],
        );
        if (leavingQueue) {
          if (state.selected_next_id === request.params.id) {
            await client.query('UPDATE request_queue_state SET selected_next_id = NULL WHERE id = 1');
            await history(client, request.params.id, user.id,
              'select_next', 'queued', 'queued', null, null, 'Selection cleared');
          }
          await reorder(client, before.filter((item) => item.id !== request.params.id).map((item) => item.id), user.id);
        }
        await history(client, request.params.id, user.id, action, row.status, transition.to,
          row.queue_position, position, action === 'assign' ? printer?.name ?? 'Unassigned' : note);
        if (action === 'approve' && !row.printer && printer) {
          await history(client, request.params.id, user.id, 'assign', 'queued', 'queued', position, position, printer.name);
        }
        return detail(client, user, request.params.id);
      });
      return { request: value, revision };
    } catch (error) {
      return errorReply(reply, error);
    }
  });

  server.put<{ Body: { orderedIds: string[]; expectedRevision: number } }>('/requests/queue', {
    preHandler: auth.operatorOnly,
    schema: { body: { type: 'object', additionalProperties: false,
      required: ['orderedIds', 'expectedRevision'], properties: {
        orderedIds: { type: 'array', uniqueItems: true, items: { type: 'string', pattern: uuid } },
        expectedRevision: revisionSchema,
      } } },
  }, async (request, reply) => {
    try {
      const { value, revision } = await withQueueMutation(pool, request.body.expectedRevision, async (client, state) => {
        const members = await queued(client);
        const memberIds = new Set(members.map((item) => item.id));
        if (members.length !== request.body.orderedIds.length ||
          request.body.orderedIds.some((id) => !memberIds.has(id))) {
          throw new RequestError(409, 'Queue membership changed; refresh and submit every queued ID exactly once', state.revision);
        }
        await reorder(client, request.body.orderedIds, auth.currentUser(request).id);
        return queueView(client, auth.currentUser(request));
      });
      return { ...value, revision };
    } catch (error) {
      return errorReply(reply, error);
    }
  });

  server.post<{ Body: { requestId: string; expectedRevision: number } }>('/requests/queue/next', {
    preHandler: auth.operatorOnly,
    schema: { body: { type: 'object', additionalProperties: false,
      required: ['requestId', 'expectedRevision'], properties: {
        requestId: { type: 'string', pattern: uuid }, expectedRevision: revisionSchema,
      } } },
  }, async (request, reply) => {
    try {
      const checked = await readQueue(pool, async (client) => {
        const { rows } = await client.query<{ revision: number; queued: boolean }>(
          `SELECT revision, EXISTS (SELECT 1 FROM print_requests WHERE id=$1 AND status='queued') AS queued
           FROM request_queue_state WHERE id=1`, [request.body.requestId],
        );
        if (!rows[0].queued || rows[0].revision !== request.body.expectedRevision) {
          throw new RequestError(409, 'Queue changed; refresh before selecting next', rows[0].revision);
        }
        return requestFiles(client, request.body.requestId, false);
      });
      await preflight(root, checked.files);
      const { value, revision } = await withQueueMutation(pool, request.body.expectedRevision, async (client, state) => {
        const members = await queued(client);
        if (!members.some((item) => item.id === request.body.requestId)) {
          throw new RequestError(409, 'Selected request is no longer queued; refresh the queue', state.revision);
        }
        assertUnchanged(checked, await requestFiles(client, request.body.requestId, true));
        if (state.selected_next_id !== request.body.requestId) {
          if (state.selected_next_id) {
            await history(client, state.selected_next_id, auth.currentUser(request).id,
              'select_next', 'queued', 'queued', null, null, 'Selection cleared');
          }
          await client.query('UPDATE request_queue_state SET selected_next_id = $1 WHERE id = 1', [request.body.requestId]);
          await history(client, request.body.requestId, auth.currentUser(request).id,
            'select_next', 'queued', 'queued', null, null, 'Selected as next');
        }
        return queueView(client, auth.currentUser(request));
      });
      return { ...value, revision };
    } catch (error) {
      return errorReply(reply, error);
    }
  });
}
