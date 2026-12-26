import type { FastifyInstance, FastifyReply } from 'fastify';
import type { PoolClient } from 'pg';
import { libraryMutationLock, transaction, type createPool } from '@print-pantry/db';
import { isProjectId, projectIdPattern, reviewLimits, type LibraryReview } from '@print-pantry/contracts';
import { generateAiOrganization } from './ai-providers.js';
import { AiError } from './ai-secrets.js';
import type { AiSettingsService } from './ai-settings.js';
import type { createAuth } from './auth.js';
import { libraryError } from './catalog.js';
import { choiceVersion, idParams, idSchema, revisionSchema } from './print-core.js';
import { createPreviewLimiter } from './preview-limit.js';
import { labelConflict, reviewEvidence, type Comparison, type ReviewFile, type ReviewProject } from './review-evidence.js';
import { reviewInput, reviewSuggestions } from './review-suggestions.js';

type Pool = ReturnType<typeof createPool>;
type Snapshot = { review: LibraryReview; fingerprint: string; comparisons: Comparison[]; appliedVersions: Record<string, string> };
type Selection = { id: string; projectIds: string[] };
type Decision = { expectedRevision: number; findingId: string; action: 'apply' | 'dismiss' | 'undo' };
const stale = () => new AiError('The review or its projects changed. Reload the review or start a new one.', 409);

async function inventory(client: PoolClient, ids: string[], lock = false) {
  if (ids.some(id => !isProjectId(id))) throw new AiError('Invalid project ID.');
  const { rows } = await client.query<Omit<ReviewProject, 'files'>>(
    `SELECT p.id, p.name, coalesce(p.english_title,p.review_title) AS title, c.relative_path AS category
     FROM projects p LEFT JOIN categories c ON c.id=p.category_id
     WHERE p.id=ANY($1::bigint[]) AND p.storage_kind='managed' AND p.missing_at IS NULL
     ORDER BY p.id ${lock ? 'FOR UPDATE OF p' : ''}`, [ids]);
  if (rows.length !== ids.length) throw new AiError('Choose available managed projects only.', 409);
  const files = await client.query<ReviewFile & { project: string }>(
    `SELECT a.project_id AS project, a.id, a.name, a.project_relative_path AS path, a.kind,
       a.relative_path, a.size_bytes, a.mtime_ms, a.content_hash, a.current_version_id AS version, v.display_name AS label
     FROM assets a JOIN asset_versions v ON v.id=a.current_version_id AND v.asset_id=a.id
     WHERE a.project_id=ANY($1::bigint[]) AND a.storage_kind='managed' AND a.missing_at IS NULL AND a.retired_at IS NULL
       AND v.missing_at IS NULL AND v.content_hash=a.content_hash AND v.size_bytes=a.size_bytes
     ORDER BY a.project_id,a.id LIMIT $2 ${lock ? 'FOR UPDATE OF a,v' : ''}`, [ids, reviewLimits.files + 1]);
  if (files.rows.length > reviewLimits.files) throw new AiError(`Select at most ${reviewLimits.files} files across these projects.`, 413);
  const count = await client.query('SELECT count(*)::int AS total FROM assets WHERE project_id=ANY($1::bigint[]) AND retired_at IS NULL', [ids]);
  if (files.rows.length !== count.rows[0].total) throw new AiError('A file or version is unavailable. Check the selected projects.', 409);
  return rows.map(row => ({ ...row, files: files.rows.filter(file => file.project === row.id) }));
}

function summary(projects: ReviewProject[]) {
  return projects.map(p => ({ id: p.id, name: p.title ?? p.name, files: p.files.length }));
}

async function load(client: Pool | PoolClient, id: string, user: string, revision?: number) {
  const row = (await client.query<{ snapshot: Snapshot }>(
    `SELECT snapshot FROM library_reviews WHERE id=$1 AND created_by=$2 ${revision === undefined ? '' : 'FOR UPDATE'}`, [id, user])).rows[0];
  if (!row) throw new AiError('Library review not found.', 404);
  if (revision !== undefined && row.snapshot.review.revision !== revision) throw stale();
  return row.snapshot;
}

async function save(client: Pool | PoolClient, snapshot: Snapshot) {
  const { review } = snapshot;
  const revision = review.revision++;
  const result = await client.query(`UPDATE library_reviews SET snapshot=$2,revision=revision+1 WHERE id=$1 AND revision=$3`,
    [review.id, snapshot, revision]);
  if (!result.rowCount) throw stale();
  return review;
}

async function current(client: PoolClient, snapshot: Snapshot) {
  const projects = await inventory(client, snapshot.review.projects.map(p => p.id), true);
  if (choiceVersion(projects) !== snapshot.fingerprint) throw stale();
  return projects;
}

async function titleTaken(client: Pool | PoolClient, id: string, title: string) {
  return (await client.query(`SELECT 1 FROM projects WHERE id<>$1 AND storage_kind='managed' AND missing_at IS NULL
    AND lower(normalize(coalesce(english_title,review_title,name)))=lower(normalize($2::text)) LIMIT 1`, [id, title])).rowCount;
}

async function flagCollisions(client: Pool | PoolClient, review: LibraryReview) {
  for (const item of review.findings) {
    if (item.state !== 'open' || item.fileId || !item.after) continue;
    if (await titleTaken(client, item.projectId, item.after)) {
      item.reason = `Another project already uses “${item.after}”. Compare the projects before choosing a title.`;
      item.kind = 'inspect';
      item.after = null;
    }
  }
}

async function decide(client: PoolClient, id: string, user: string, input: Decision) {
  const snapshot = await load(client, id, user, input.expectedRevision);
  const { review } = snapshot;
  const item = review.findings.find(f => f.id === input.findingId);
  if (!item || item.state !== (input.action === 'undo' ? 'applied' : 'open')) throw stale();
  if (review.ai?.status === 'pending') {
    if (Date.now() - Date.parse(review.ai.startedAt) < 120_000) throw stale();
    review.ai.status = 'failed';
    review.ai.error = 'AI review interrupted. Start a new review to try again.';
  }
  if (input.action === 'dismiss') {
    item.state = 'dismissed';
    return save(client, snapshot);
  }
  if (item.kind === 'inspect' || !item.after) throw new AiError('Inspection notes cannot change the catalog.');
  await client.query('SELECT pg_advisory_xact_lock($1)', [libraryMutationLock]);
  if (input.action === 'undo') {
    // Undo only our own label. An unrelated edit must neither strand it nor
    // silently refresh the evidence for other unapproved findings.
    const projects = await inventory(client, review.projects.map(p => p.id), true).catch(error => {
      if (error instanceof AiError && (error.status === 409 || error.status === 413)) return undefined;
      throw error;
    });
    const result = item.fileId
      ? await client.query(`UPDATE asset_versions v SET display_name=NULL FROM assets a, projects p
          WHERE v.id=$1 AND v.display_name=$2 AND v.asset_id=$3 AND a.id=v.asset_id AND a.current_version_id=v.id
          AND a.project_id=$4 AND p.id=a.project_id AND p.storage_kind='managed' AND a.storage_kind='managed'
          AND p.missing_at IS NULL AND a.missing_at IS NULL AND a.retired_at IS NULL AND v.missing_at IS NULL`,
        [snapshot.appliedVersions[item.id], item.after, item.fileId, item.projectId])
      : await client.query(`UPDATE projects SET review_title=NULL,updated_at=now()
          WHERE id=$1 AND review_title=$2 AND name=$3 AND storage_kind='managed' AND missing_at IS NULL
          RETURNING coalesce(english_title,name) AS name`,
        [item.projectId, item.after, item.before]);
    if (!result.rowCount) throw stale();
    item.state = 'undone';
    const target = review.projects.find(p => p.id === item.projectId)!;
    if (!item.fileId) target.name = result.rows[0].name;
    if (projects && choiceVersion(projects) === snapshot.fingerprint) {
      const project = projects.find(p => p.id === item.projectId)!;
      if (item.fileId) project.files.find(f => f.id === item.fileId)!.label = null;
      else project.title = null;
      snapshot.fingerprint = choiceVersion(projects);
    }
    return save(client, snapshot);
  }
  const projects = await current(client, snapshot);
  const project = projects.find(p => p.id === item.projectId)!;
  const next = item.after;
  // Suggestions only fill empty overrides; undo never rewrites canonical data.
  if (item.fileId) {
    const file = project.files.find(f => f.id === item.fileId);
    if (!file || file.label !== null) throw stale();
    if (labelConflict(project, file, next)) throw new AiError('That file label is already in use.', 409);
    await client.query('UPDATE asset_versions SET display_name=$2 WHERE id=$1', [file.version, next]);
    snapshot.appliedVersions[item.id] = file.version;
    file.label = next;
  } else {
    if (project.title !== null) throw stale();
    if (await titleTaken(client, project.id, next)) throw new AiError('Another project already uses this title.', 409);
    await client.query('UPDATE projects SET review_title=$2,updated_at=now() WHERE id=$1', [project.id, next]);
    project.title = next;
  }
  item.state = 'applied';
  review.projects = summary(projects);
  snapshot.fingerprint = choiceVersion(projects);
  return save(client, snapshot);
}

export function registerLibraryReview(server: FastifyInstance, pool: Pool, auth: ReturnType<typeof createAuth>,
  root: string | undefined, ai: AiSettingsService) {
  const operator = { preHandler: auth.operatorOnly };
  const limit = createPreviewLimiter(2, 2);
  async function respond<T>(reply: FastifyReply, work: () => Promise<T>) {
    try { return await work(); }
    catch (error) {
      if (error instanceof AiError) return reply.code(error.status).send({ error: error.message });
      return libraryError(reply, error);
    }
  }
  const base = '/library/reviews';
  server.get(base, operator, async request => {
    const { rows } = await pool.query(`SELECT id, created_at AS "createdAt", snapshot#>'{review,projects}' AS projects
      FROM library_reviews WHERE created_by=$1 ORDER BY created_at DESC LIMIT 20`, [auth.currentUser(request).id]);
    return { reviews: rows };
  });
  server.get<{ Params: { id: string } }>(`${base}/:id`, { ...operator, schema: { params: idParams } },
    (request, reply) => respond(reply, async () => (await load(pool, request.params.id, auth.currentUser(request).id)).review));
  server.post<{ Body: Selection }>(base, { ...operator, schema: { body: {
    type: 'object', additionalProperties: false, required: ['id', 'projectIds'], properties: {
      id: idSchema, projectIds: { type: 'array', minItems: 1, maxItems: reviewLimits.projects, uniqueItems: true,
        items: { type: 'string', pattern: projectIdPattern } },
    },
  } } }, (request, reply) => respond(reply, () => limit(async () => {
    const { id, projectIds } = request.body;
    const user = auth.currentUser(request).id;
    const projects = await transaction(pool, client => inventory(client, projectIds), true);
    const { findings, comparisons, compared, skipped } = await reviewEvidence(projects, root);
    const review: LibraryReview = { id, createdAt: new Date().toISOString(), revision: 0, projects: summary(projects),
      findings, compared, skipped, ai: null };
    await flagCollisions(pool, review);
    const snapshot: Snapshot = { review, fingerprint: choiceVersion(projects), comparisons, appliedVersions: {} };
    await pool.query('INSERT INTO library_reviews(id,created_by,snapshot) VALUES($1,$2,$3) ON CONFLICT DO NOTHING', [id, user, snapshot]);
    const stored = await load(pool, id, user);
    if (stored.review.projects.some(p => !projectIds.includes(p.id)) || stored.review.projects.length !== projectIds.length) throw stale();
    return stored.review;
  })));
  server.post<{ Params: { id: string }; Body: Decision }>(`${base}/:id/decision`, { ...operator, schema: { params: idParams,
    body: { type: 'object', additionalProperties: false, required: ['expectedRevision', 'findingId', 'action'], properties: {
      expectedRevision: revisionSchema, findingId: idSchema, action: { type: 'string', enum: ['apply', 'dismiss', 'undo'] },
    } },
  } }, (request, reply) => respond(reply, () => transaction(pool, client =>
    decide(client, request.params.id, auth.currentUser(request).id, request.body))));
  server.post<{ Params: { id: string }; Body: { expectedRevision: number; providerId: string; settingsRevision: number; consent: true } }>(
    `${base}/:id/ai`, { ...operator, schema: { params: idParams, body: {
      type: 'object', additionalProperties: false, required: ['expectedRevision', 'providerId', 'settingsRevision', 'consent'],
      properties: { expectedRevision: revisionSchema, providerId: idSchema, settingsRevision: revisionSchema, consent: { const: true } },
    } } }, (request, reply) => respond(reply, () => limit(async () => {
      const { id } = request.params;
      const user = auth.currentUser(request).id;
      const { expectedRevision, providerId, settingsRevision } = request.body;
      const previous = await load(pool, id, user);
      if (previous.review.ai) return previous.review;
      const profile = await ai.runtime(providerId);
      const settings = await ai.get();
      if (settings.revision !== settingsRevision || settings.defaultProviderId !== providerId) throw stale();
      const { snapshot, input } = await transaction(pool, async client => {
        const snapshot = await load(client, id, user, expectedRevision);
        const { review } = snapshot;
        if (review.ai) throw stale();
        const projects = await current(client, snapshot);
        const input = reviewInput(projects, snapshot.comparisons, review.findings.filter(f => f.state === 'open'));
        if (input.prompt.length > profile.maxInputChars) throw new AiError('This inventory exceeds the provider limit. Select fewer projects.', 413);
        review.ai = { status: 'pending', model: profile.model!, error: null, startedAt: new Date().toISOString() };
        await save(client, snapshot);
        return { snapshot, input };
      });
      const { review } = snapshot;
      try {
        const text = await generateAiOrganization(profile, input);
        await transaction(pool, async client => {
          const projects = await current(client, snapshot);
          review.findings.push(...reviewSuggestions(text, projects, review.findings));
          await flagCollisions(client, review);
          review.ai!.status = 'ready';
          await save(client, snapshot);
        });
        return review;
      } catch (error) {
        const saved = await load(pool, id, user);
        if (saved.review.ai?.status !== 'pending') return saved.review;
        saved.review.ai = { ...saved.review.ai, status: 'failed',
          error: error instanceof AiError ? error.message : 'The review could not finish. Check the saved review before starting another.' };
        return save(pool, saved);
      }
    })));
}
