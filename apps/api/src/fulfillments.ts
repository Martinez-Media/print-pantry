import type { FastifyInstance } from 'fastify';
import { transaction } from '@print-pantry/db';
import { displayNameSql } from './display-language.js';
import { isProjectId, projectIdPattern, type ConfirmFulfillment, type PendingFulfillment,
  type SubmitFulfillment } from '@print-pantry/contracts';
import type { createAuth, User } from './auth.js';
import type { createRequest, detail } from './requests.js';
import { choiceVersionSchema, errorReply, idParams, idSchema, intentSchema, normalizeIntent, noteSchema, type Connection, type Pool,
  lockSubmission, readQueue, recordProjectSubmission, RequestError, revisionSchema, selectionSchema, swatchFor, text, withQueueMutation } from './print-core.js';
import { normalizedSelection, preflight, projectName, selectionFiles } from './print-files.js';

const project = { type: 'string', pattern: projectIdPattern };

export async function submissions(client: Connection, user: User, id?: string) {
  const result = await client.query<PendingFulfillment>(
    `SELECT s.id, s.request_id AS "importId", s.source_url AS "sourceUrl", s.profile_id AS "profileId",
            s.notes, s.title, s.print, s.created_at AS "createdAt", 'print' AS intent,
            json_build_object('id',u.id,'username',u.username,'role',u.role) AS requester,
            p.id AS "projectId", coalesce(pr.project_name, ${displayNameSql()}) AS "projectName", pr.id AS "printRequestId"
     FROM import_submissions s
     JOIN users u ON u.id=s.requester_id
     LEFT JOIN import_requests r ON r.id=s.request_id
     JOIN projects p ON p.id=CASE WHEN s.request_id IS NULL THEN s.project_id ELSE r.project_id END
     LEFT JOIN print_requests pr ON pr.submission_id=s.id
     WHERE s.print IS NOT NULL AND (s.request_id IS NULL OR r.status='imported')
       AND ($1::uuid IS NULL OR s.requester_id=$1)
       AND (($2::uuid IS NULL AND pr.id IS NULL) OR s.id=$2)
     ORDER BY s.created_at, s.id`, [user.role === 'operator' ? null : user.id, id ?? null],
  );
  return result.rows;
}

export function registerFulfillments(
  server: FastifyInstance, pool: Pool, auth: ReturnType<typeof createAuth>, root: string | undefined,
  create: typeof createRequest, requestDetail: typeof detail,
) {
  server.get('/fulfillments', { preHandler: auth.authenticate }, async (request) =>
    ({ items: await submissions(pool, auth.currentUser(request)) }));

  server.post<{ Body: SubmitFulfillment }>('/fulfillments', {
    preHandler: auth.authenticate,
    schema: { body: { ...intentSchema, required: [...intentSchema.required, 'projectId', 'submissionKey'],
      properties: { ...intentSchema.properties, projectId: project, submissionKey: idSchema, notes: noteSchema } } },
  }, async (request, reply) => {
    const input = request.body;
    if (!isProjectId(input.projectId)) return reply.code(400).send({ error: 'Invalid project ID' });
    const user = auth.currentUser(request);
    const print = normalizeIntent(input);
    try {
      const result = await transaction(pool, async (client) => {
        await lockSubmission(client, user.id, input.submissionKey);
        const [entry] = (await client.query<{ id: string; same: boolean }>(
          `SELECT s.id, s.request_id IS NULL AND s.project_id=$3 AND s.notes IS NOT DISTINCT FROM $4
            AND (s.print - 'swatch')=$5::jsonb AND pr.confirmation->>'kind' IS DISTINCT FROM 'direct' AS same
           FROM import_submissions s LEFT JOIN print_requests pr ON pr.submission_id=s.id
           WHERE s.requester_id=$1 AND s.submission_key=$2`,
          [user.id, input.submissionKey, input.projectId, text(input.notes), print],
        )).rows;
        if (entry && !entry.same) throw new RequestError(409, 'Submission key already used for different content');
        let id = entry?.id;
        if (!entry) {
          await projectName(client, input.projectId, true);
          const snapshot = { ...print, swatch: await swatchFor(client, print.preference) };
          id = await recordProjectSubmission(client, user.id, input.projectId, input.submissionKey, text(input.notes), snapshot);
        }
        return { submission: (await submissions(client, user, id))[0], created: !entry };
      });
      return reply.code(result.created ? 201 : 200).send({ submission: result.submission });
    } catch (error) { return errorReply(reply, error); }
  });

  server.post<{ Params: { id: string }; Body: ConfirmFulfillment }>('/fulfillments/:id', {
    preHandler: auth.operatorOnly,
    schema: { params: idParams, body: { type: 'object', additionalProperties: false,
      required: ['expectedRevision', 'projectId', 'selected'],
      properties: { expectedRevision: revisionSchema, projectId: project,
        selected: selectionSchema, optionId: idSchema, optionVersion: choiceVersionSchema, variantNote: noteSchema } } },
  }, async (request, reply) => {
    const { id } = request.params;
    const user = auth.currentUser(request);
    const { projectId, expectedRevision, optionId, optionVersion, variantNote } = request.body;
    try {
      const selected = normalizedSelection(request.body.selected);
      const confirmation = { projectId, selected, optionId: optionId ?? null, optionVersion, variantNote: text(variantNote) };
      const replay = () => readQueue(pool, async (client) => {
        const [existing] = (await client.query<{ id: string; same: boolean; revision: number }>(
          `SELECT r.id, r.confirmation=$2::jsonb AS same, q.revision FROM print_requests r
           CROSS JOIN request_queue_state q WHERE r.submission_id=$1 AND q.id=1`, [id, confirmation],
        )).rows;
        if (!existing) return null;
        if (!existing.same) throw new RequestError(409, 'Submission was already fulfilled with a different selection');
        return { request: await requestDetail(client, user, existing.id), revision: existing.revision };
      });
      const existing = await replay();
      if (existing) return existing;
      const ready = async (client: Connection) => {
        const [item] = await submissions(client, user, id);
        if (!item || item.projectId !== projectId) throw new RequestError(409, 'Submission is not ready for this project');
        return item;
      };
      await ready(pool);
      await projectName(pool, projectId, false);
      const files = await selectionFiles(pool, projectId, selected, false);
      await preflight(root, files);
      try {
        const { value, revision } = await withQueueMutation(pool, expectedRevision, async (client) => {
          const item = await ready(client);
          if (item.printRequestId) throw new RequestError(409, 'Already fulfilled');
          return create(client, user, {
            projectId, selected, optionId, optionVersion, notes: item.notes, quantity: item.print.quantity,
            preference: item.print.preference, variantNote: text(variantNote) ?? item.print.variantNote,
          }, { id, requesterId: item.requester.id, swatch: item.print.swatch, confirmation, files });
        });
        return { request: value, revision };
      } catch (error) {
        // Another operator may have confirmed this exact submission during the file checks.
        if (error instanceof RequestError && error.status === 409) {
          const retry = await replay();
          if (retry) return retry;
        }
        throw error;
      }
    } catch (error) { return errorReply(reply, error); }
  });
}
