import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { displayNameSql } from './display-language.js';
import type { PoolClient } from 'pg';
import { transaction } from '@print-pantry/db';
import { isProjectId, projectIdPattern } from '@print-pantry/contracts';
import type {
  ImportDecision, ImportMatch, ImportPage, ImportRequest, ImportSource, ImportStatus, ImportSubmission, SubmitImport,
} from '@print-pantry/contracts';
import type { createAuth, User } from './auth.js';
import { importSource, InvalidSourceUrlError } from './import-sources.js';
import { lookupModelTitle } from './model-title.js';
import {
  type Connection, type Pool, errorReply, fileAccess, intentSchema, lockSubmission, normalizeIntent,
  readQueue, RequestError, swatchFor, text, uuid, idParams as params, choiceVersion,
} from './print-core.js';

type ImportDecisionInput = Pick<ImportDecision, 'action' | 'expectedRevision' | 'note'> & { expectedMembershipVersion?: string };

type ImportRow = {
  id: string; source_key: string; source_url: string; canonical_url: string;
  provider: ImportSource['provider']; external_model_id: string | null;
  external_profile_id: string | null; title: string | null; status: ImportStatus;
  revision: number; membership_version: string | null; project_id: string | null; created_at: Date; updated_at: Date;
};
type SubmissionRow = {
  id: string; request_id: string; requester_id: string; username: string; role: User['role'];
  source_url: string; title: string | null; notes: string | null; created_at: Date;
  withdrawn_at: Date | null; pending_print_count: number;
  profile_id: string | null; print: ImportSubmission['print']; print_request_id: string | null;
};
type EventRow = {
  id: string; request_id: string; actor_id: string; username: string; role: User['role'];
  status: ImportStatus; note: string | null; created_at: Date;
};

const urlBody = {
  type: 'object', additionalProperties: false, required: ['url'],
  properties: { url: { type: 'string', minLength: 1, maxLength: 2048 } },
} as const;
const visible = `($1::uuid IS NULL OR EXISTS
  (SELECT 1 FROM import_submissions s WHERE s.request_id = r.id AND s.requester_id = $1))`;
// Include every submission, not just the newest 100 displayed in the queue.
const membershipVersion = `encode(sha256(convert_to(coalesce(
  string_agg(s.id::text || ':' || s.requester_id::text || ':' || (s.withdrawn_at IS NOT NULL)::text, ',' ORDER BY s.id), ''), 'UTF8')), 'hex')`;
const importQuery = `SELECT r.*, CASE WHEN $1::uuid IS NULL THEN
  (SELECT ${membershipVersion} FROM import_submissions s WHERE s.request_id = r.id)
  END AS membership_version FROM import_requests r WHERE ${visible}`;
const activeStatuses = ['submitted', 'awaiting_files', 'ready_for_review', 'publishing', 'catalog_pending'];

function sourceOf(row: ImportRow): ImportSource {
  return {
    url: row.source_url, canonicalUrl: row.canonical_url, key: row.source_key,
    provider: row.provider, modelId: row.external_model_id, profileId: row.external_profile_id,
  };
}

function byImport<T extends { request_id: string }>(rows: T[]) {
  const grouped = new Map<string, T[]>();
  for (const row of rows) {
    const entries = grouped.get(row.request_id) ?? [];
    entries.push(row);
    grouped.set(row.request_id, entries);
  }
  return grouped;
}

const submissionLimit = 100;
function submissionCursor(version: string, offset: number) {
  return `${offset}:${choiceVersion(version, offset)}`;
}

function present(user: User, row: ImportRow, submissions: SubmissionRow[], events: EventRow[], offset: number): ImportRequest {
  const own = user.role === 'requester' ? submissions[0] : undefined;
  return {
    id: row.id, source: own?.source_url ? importSource(own.source_url) : sourceOf(row),
    title: own ? own.title : row.title, status: row.status,
    pendingPrintCount: ['declined', 'canceled'].includes(row.status) ? 0 : submissions[0]?.pending_print_count ?? 0,
    revision: row.revision, projectId: row.project_id,
    ...(row.membership_version && (submissions.length > submissionLimit
      ? { nextSubmissions: submissionCursor(row.membership_version, offset + submissionLimit) }
      : { membershipVersion: row.membership_version })),
    createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString(),
    submissions: submissions.slice(0, submissionLimit).map((s) => ({
      id: s.id, requester: { id: s.requester_id, username: s.username, role: s.role },
      profileId: s.profile_id ?? (s.source_url ? importSource(s.source_url).profileId : null),
      withdrawnAt: s.withdrawn_at?.toISOString() ?? null,
      intent: s.print ? 'print' : 'save', print: s.print, printRequestId: s.print_request_id,
      sourceUrl: s.source_url, title: s.title, notes: s.notes, createdAt: s.created_at.toISOString(),
    })),
    history: events.map((e) => ({
      id: e.id, actor: { id: e.actor_id, username: e.username, role: e.role },
      status: e.status, note: fileAccess(user) ? e.note : null, createdAt: e.created_at.toISOString(),
    })),
  };
}

async function importsWithHistory(client: PoolClient, user: User, rows: ImportRow[], offset = 0): Promise<ImportRequest[]> {
  if (!rows.length) return [];
  const params = [rows.map(row => row.id), user.role === 'operator' ? null : user.id];
  const submissions = byImport((await client.query<SubmissionRow>(
    `SELECT * FROM (
       SELECT s.*, u.username, u.role, pr.id AS print_request_id,
              (count(*) FILTER (WHERE s.print IS NOT NULL AND s.withdrawn_at IS NULL AND pr.id IS NULL)
                OVER (PARTITION BY s.request_id))::int AS pending_print_count,
              row_number() OVER (PARTITION BY s.request_id ORDER BY s.created_at DESC, s.id DESC) AS position
       FROM import_submissions s JOIN users u ON u.id = s.requester_id
       LEFT JOIN print_requests pr ON pr.submission_id = s.id
       WHERE s.request_id = ANY($1::uuid[]) AND ($2::uuid IS NULL OR s.requester_id = $2)
     ) ranked WHERE position > $3 AND position <= $4 ORDER BY request_id, position`,
    [...params, offset, offset + submissionLimit + 1],
  )).rows);
  const events = byImport((await client.query<EventRow>(
    `SELECT * FROM (
       SELECT e.*, u.username, u.role,
              row_number() OVER (PARTITION BY e.request_id ORDER BY e.created_at DESC, e.id DESC) AS position
       FROM import_events e JOIN users u ON u.id = e.actor_id
       WHERE e.request_id = ANY($1::uuid[]) AND ($2::uuid IS NULL OR e.actor_id = $2 OR u.role = 'operator')
     ) ranked WHERE position <= 100 ORDER BY request_id, position`, params,
  )).rows);
  return rows.map(row => present(user, row, submissions.get(row.id) ?? [], events.get(row.id) ?? [], offset));
}

async function detail(client: PoolClient, user: User, id: string, cursor?: string): Promise<ImportRequest | null> {
  const { rows } = await client.query<ImportRow>(
    `${importQuery} AND r.id = $2`, [user.role === 'operator' ? null : user.id, id],
  );
  const offset = cursor ? Number(cursor.split(':')[0]) : 0;
  if (cursor && rows.length && (!rows[0].membership_version ||
      submissionCursor(rows[0].membership_version, offset) !== cursor)) {
    throw new RequestError(409, 'Import submissions changed. Refresh imports and review everyone from the beginning.');
  }
  return (await importsWithHistory(client, user, rows, offset))[0] ?? null;
}

function legacySourcePattern(source: ImportSource): string | null {
  if (!source.modelId) return null;
  const model = source.modelId;
  const end = '(-|/|[?#]|$)';
  if (source.provider === 'makerworld') return `^https?://(www\\.)?makerworld\\.com/([a-z]{2}(-[a-z]{2})?/)?models/${model}${end}`;
  if (source.provider === 'printables') return `^https?://(www\\.)?printables\\.com/([a-z]{2}/)?model/${model}${end}`;
  if (source.provider === 'thingiverse') return `^https?://(www\\.)?thingiverse\\.com/thing:${model}(/|[?#]|$)`;
  return null;
}

export async function findImportMatches(client: Connection, source: ImportSource): Promise<ImportMatch> {
  const projects = await client.query<ImportMatch['projects'][number]>(
    `SELECT p.id, ${displayNameSql()} AS name, p.storage_kind AS "storageKind", (p.storage_kind='managed' AND p.missing_at IS NULL) AS available FROM projects p
     WHERE EXISTS (SELECT 1 FROM project_sources s WHERE s.project_id = p.id AND s.source_key = $1)
        OR p.source_url = ANY($2::text[])
        OR ($3::text IS NOT NULL AND p.source_url ~* $3)
     ORDER BY p.id LIMIT 50`,
    [source.key, [source.url, source.canonicalUrl], legacySourcePattern(source)],
  );
  const pending = await client.query<{ id: string; status: ImportStatus }>(
    `SELECT id, status FROM import_requests WHERE source_key = $1
     AND status = ANY($2::text[])`, [source.key, activeStatuses],
  );
  return { source, projects: projects.rows, pending: pending.rows[0] ?? null };
}

export function registerImports(
  server: FastifyInstance, pool: Pool, auth: ReturnType<typeof createAuth>,
) {
  const isolated = process.env.MODEL_TITLE_WORKER ?? 'false';
  if (isolated !== 'true' && isolated !== 'false') throw new Error('MODEL_TITLE_WORKER must be true or false');
  server.post<{ Body: { url: string } }>('/imports/title', {
    preHandler: auth.authenticate, schema: { body: urlBody },
  }, async (request, reply) => {
    try {
      return { title: await lookupModelTitle(importSource(request.body.url), isolated === 'true') };
    } catch (error) {
      if (error instanceof InvalidSourceUrlError) return reply.code(400).send({ error: error.message });
      request.log.warn('Public model title unavailable; use the local suggestion.');
      return { title: null };
    }
  });
  server.post<{ Body: { url: string } }>('/imports/check', {
    preHandler: auth.authenticate, schema: { body: urlBody },
  }, async (request, reply) => {
    try {
      return await findImportMatches(pool, importSource(request.body.url));
    } catch (error) {
      if (!(error instanceof InvalidSourceUrlError)) throw error;
      return reply.code(400).send({ error: error.message });
    }
  });

  server.get<{ Querystring: { page?: number; pageSize?: number } }>('/imports', {
    preHandler: auth.authenticate,
    schema: { querystring: {
      type: 'object', additionalProperties: false, properties: {
        page: { type: 'integer', minimum: 1, maximum: 1000000, default: 1 },
        pageSize: { type: 'integer', minimum: 1, maximum: 50, default: 20 },
      },
    } },
  }, async (request): Promise<ImportPage> => {
    const user = auth.currentUser(request);
    const { page = 1, pageSize = 20 } = request.query;
    const requester = user.role === 'operator' ? null : user.id;
    return readQueue(pool, async client => {
      const { rows } = await client.query<ImportRow>(
        `${importQuery} ORDER BY r.created_at DESC, r.id DESC LIMIT $2 OFFSET $3`,
        [requester, pageSize, (page - 1) * pageSize],
      );
      const count = await client.query<{ total: number }>(
        `SELECT count(*)::int AS total FROM import_requests r WHERE ${visible}`, [requester],
      );
      return { items: await importsWithHistory(client, user, rows), page, pageSize, total: count.rows[0].total };
    });
  });

  server.get<{ Params: { id: string }; Querystring: { submissions?: string } }>('/imports/:id', {
    preHandler: auth.authenticate, schema: { params, querystring: { type: 'object', properties: {
      submissions: { type: 'string', pattern: '^[1-9][0-9]{0,9}:[a-f0-9]{64}$' },
    } } },
  }, async (request, reply) => {
    try {
      const user = auth.currentUser(request);
      if (request.query.submissions && user.role !== 'operator') throw new RequestError(403, 'Operator access required');
      const item = await readQueue(pool, client => detail(client, user, request.params.id, request.query.submissions));
      if (!item) return reply.code(404).send({ error: 'Import request not found' });
      return { request: item };
    } catch (error) { return errorReply(reply, error); }
  });

  server.post<{ Body: SubmitImport }>('/imports', {
    preHandler: auth.authenticate,
    schema: { body: {
      ...urlBody, required: ['url', 'submissionKey'],
      properties: {
        ...urlBody.properties, title: { type: 'string', maxLength: 256 },
        startReview: { type: 'boolean' },
        notes: { type: 'string', maxLength: 2000 },
        intent: { type: 'string', enum: ['save', 'print'] }, print: intentSchema,
        projectId: { type: 'string', pattern: projectIdPattern },
        submissionKey: { type: 'string', pattern: uuid },
      },
    } },
  }, async (request, reply) => {
    let source: ImportSource;
    try {
      source = importSource(request.body.url);
    } catch (error) {
      if (!(error instanceof InvalidSourceUrlError)) throw error;
      return reply.code(400).send({ error: error.message });
    }
    return submit(request, reply, request.body, source);
  });

  server.post<{ Body: Pick<SubmitImport, 'submissionKey' | 'notes'> & { title: string } }>('/imports/local', {
    preHandler: auth.operatorOnly,
    schema: { body: {
      type: 'object', additionalProperties: false, required: ['submissionKey', 'title'],
      properties: {
        submissionKey: { type: 'string', pattern: uuid },
        title: { type: 'string', minLength: 1, maxLength: 256, pattern: '\\S' },
        notes: { type: 'string', maxLength: 2000 },
      },
    } },
  }, async (request, reply) => {
    const source: ImportSource = {
      provider: 'local', key: `local:${randomUUID()}`, url: '', canonicalUrl: '', modelId: null, profileId: null,
    };
    return submit(request, reply, { ...request.body, url: '', intent: 'save', startReview: true }, source);
  });

  async function submit(request: FastifyRequest, reply: FastifyReply, input: SubmitImport, source: ImportSource) {
    const user = auth.currentUser(request);
    if (input.startReview && (user.role !== 'operator' || request.headers['x-expected-operator'] !== user.id)) {
      return reply.code(403).send({ error: 'Sign in as the same operator to prepare files.' });
    }
    if (input.startReview && (input.print || input.projectId)) return reply.code(400).send({ error: 'Start a file review for a new library project only.' });
    if ((input.intent === 'print') !== Boolean(input.print) || (input.projectId && !isProjectId(input.projectId))) {
      return reply.code(400).send({ error: 'Provide print preferences only for a print submission and a valid project ID' });
    }
    const print = input.print ? normalizeIntent(input.print) : null;
    try {
      const result = await transaction(pool, async client => {
        await lockSubmission(client, user.id, input.submissionKey);
        const previous = await client.query<{ id: string; request_id: string; same: boolean }>(
          `SELECT id, request_id, source_url = $3 AND title IS NOT DISTINCT FROM $4 AND notes IS NOT DISTINCT FROM $5
             AND (print - 'swatch') IS NOT DISTINCT FROM $6::jsonb AND project_id IS NOT DISTINCT FROM $7 AS same
           FROM import_submissions WHERE requester_id = $1 AND submission_key = $2`,
          [user.id, input.submissionKey, source.url, text(input.title), text(input.notes), print, input.projectId ?? null],
        );
        if (previous.rows[0]) {
          const entry = previous.rows[0];
          if (!entry.same) throw new RequestError(409, 'Submission key was already used for different content; submit again with a new key');
          const item = await detail(client, user, entry.request_id);
          return { request: item, submissionId: entry.id, joined: true, created: false };
        }
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 98418))', [source.key]);
        const pending = await client.query<{ id: string }>(
          `SELECT id FROM import_requests WHERE source_key = $1
           AND status = ANY($2::text[]) FOR UPDATE`, [source.key, activeStatuses],
        );
        let match: string | undefined;
        if (input.projectId || print) {
          const available = (await findImportMatches(client, source)).projects.filter((project) => project.available);
          match = input.projectId ? available.find((project) => project.id === input.projectId)?.id : available[0]?.id;
          if ((input.projectId && !match) || (!input.projectId && available.length > 1)) {
            throw new RequestError(409, 'Choose an available managed project matching this source');
          }
        }
        const snapshot = print ? { ...print, swatch: await swatchFor(client, print.preference) } : null;
        if (input.startReview && source.provider !== 'local' && (pending.rowCount || (await findImportMatches(client, source)).projects.length)) {
          throw new RequestError(409, 'This link already exists. Check the source before adding files.');
        }
        let id = match ? undefined : pending.rows[0]?.id;
        const joined = !!id;
        if (!id) {
          // Only the individual submission should carry a requested MakerWorld profile into publication.
          const shared = source.profileId && source.modelId ? importSource(source.canonicalUrl) : source;
          const added = await client.query<{ id: string }>(
            `INSERT INTO import_requests
             (source_key, source_url, canonical_url, provider, external_model_id, external_profile_id, title, status, project_id)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
            [shared.key, shared.url, shared.canonicalUrl, shared.provider, shared.modelId, shared.profileId, text(input.title),
              match ? 'imported' : 'submitted', match ?? null],
          );
          id = added.rows[0].id;
          await client.query(
            `INSERT INTO import_events (request_id, actor_id, status) VALUES ($1,$2,$3)`,
            [id, user.id, match ? 'imported' : 'submitted'],
          );
          if (input.startReview) {
            await client.query("UPDATE import_requests SET status='awaiting_files',revision=revision+1 WHERE id=$1", [id]);
            await client.query("INSERT INTO import_events (request_id, actor_id, status) VALUES ($1,$2,'awaiting_files')", [id, user.id]);
          }
        }
        const submission = await client.query<{ id: string }>(
          `INSERT INTO import_submissions (request_id, requester_id, submission_key, source_url, title, notes, profile_id, print, project_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
          [id, user.id, input.submissionKey, source.url, text(input.title), text(input.notes),
            source.profileId, snapshot, input.projectId ?? null],
        );
        const item = await detail(client, user, id);
        return { request: item, submissionId: submission.rows[0].id, joined, created: true };
      });
      return reply.code(result.created ? 201 : 200).send({ request: result.request, submissionId: result.submissionId, joined: result.joined });
    } catch (error) {
      return errorReply(reply, error);
    }
  }

  server.patch<{ Params: { id: string }; Body: ImportDecisionInput }>('/imports/:id', {
    preHandler: auth.operatorOnly,
    schema: { params, body: {
      type: 'object', additionalProperties: false, required: ['action', 'expectedRevision'],
      properties: {
        action: { type: 'string', enum: ['accept', 'decline', 'cancel'] },
        expectedRevision: { type: 'integer', minimum: 0 },
        expectedMembershipVersion: { type: 'string', pattern: '^[a-f0-9]{64}$' },
        note: { type: 'string', maxLength: 2000 },
      },
    } },
  }, async (request, reply) => {
    const input = request.body;
    const note = text(input.note);
    if (input.action !== 'accept' && !note) {
      return reply.code(400).send({ error: 'A reason is required when declining or canceling an import' });
    }
    const user = auth.currentUser(request);
    const expected = request.headers['x-expected-operator'];
    if (expected !== undefined && expected !== user.id) {
      return reply.code(403).send({ error: 'The signed-in operator changed. Reload before continuing.' });
    }
    try {
      return await transaction(pool, async client => {
        const claim = await client.query<{ locked: boolean }>(
          'SELECT pg_try_advisory_xact_lock(hashtextextended($1, 98419)) AS locked', [request.params.id],
        );
        if (!claim.rows[0].locked) {
          throw new RequestError(409, 'Files are being processed; retry after the current operation finishes');
        }
        const locked = await client.query<Pick<ImportRow, 'id' | 'status' | 'revision'>>(
          'SELECT id, status, revision FROM import_requests WHERE id = $1 FOR UPDATE', [request.params.id],
        );
        const row = locked.rows[0];
        if (!row) throw new RequestError(404, 'Import request not found');
        if (row.revision !== input.expectedRevision ||
            !['submitted', 'awaiting_files', 'ready_for_review'].includes(row.status) ||
            (input.action === 'accept' && row.status !== 'submitted')) {
          throw new RequestError(409, 'Import changed or action is unavailable; refresh and retry');
        }
        if (input.action !== 'accept') {
          if (!input.expectedMembershipVersion) throw new RequestError(400, 'Review the import submissions before declining or canceling');
          // Joins lock this same request. Use a fresh statement snapshot after waiting for that lock.
          const members = await client.query<{ version: string }>(
            `SELECT ${membershipVersion} AS version FROM import_submissions s WHERE s.request_id = $1`, [row.id],
          );
          if (members.rows[0].version !== input.expectedMembershipVersion) {
            throw new RequestError(409, 'Import submissions changed; review everyone affected before confirming');
          }
        }
        const status: ImportStatus = input.action === 'accept' ? 'awaiting_files' : input.action === 'decline' ? 'declined' : 'canceled';
        await client.query(
          'UPDATE import_requests SET status = $2, revision = revision + 1, updated_at = now() WHERE id = $1',
          [row.id, status],
        );
        await client.query(
          'INSERT INTO import_events (request_id, actor_id, status, note) VALUES ($1,$2,$3,$4)',
          [row.id, user.id, status, note],
        );
        return { request: await detail(client, user, row.id) };
      });
    } catch (error) {
      return errorReply(reply, error);
    }
  });
}
