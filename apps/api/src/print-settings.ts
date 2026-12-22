import { isProjectId, projectIdPattern, type Printer, type PrintOption, type PrintSettings,
  type PrintSwatch } from '@print-pantry/contracts';
import type { FastifyInstance } from 'fastify';
import type { createAuth } from './auth.js';
import { type Connection, type Pool, errorReply, fileAccess, idParams, idSchema, noteSchema, readQueue,
  RequestError, revisionSchema, selectionSchema, swatchVersion, text, withQueueMutation } from './print-core.js';
import { assertUnchanged, normalizedSelection, optionFields, type OptionRow, optionVersion, preflight, projectName, selectionFiles } from './print-files.js';

const label = { type: 'string', maxLength: 100, pattern: '\\S' };
const project = { type: 'string', pattern: projectIdPattern };

async function queueRevision(client: Connection) {
  const { revision } = (await client.query<{ revision: number }>(
    'SELECT revision FROM request_queue_state WHERE id = 1',
  )).rows[0];
  return revision;
}

export async function settings(client: Connection, operator: boolean): Promise<PrintSettings> {
  const revision = await queueRevision(client);
  const swatches = (await client.query<PrintSwatch>('SELECT * FROM print_swatches ORDER BY material, color')).rows;
  const printers = operator ? (await client.query<Printer>('SELECT * FROM printers ORDER BY name')).rows : [];
  return { revision, swatches: swatches.map(s => ({ ...s, version: swatchVersion(s) })), printers };
}

export async function availablePrinter(client: Connection, id: string | null) {
  if (!id) return null;
  const [printer] = (await client.query<Printer>('SELECT * FROM printers WHERE id = $1 AND available', [id])).rows;
  if (!printer) throw new RequestError(409, 'Printer is unavailable; choose another printer');
  return printer;
}

export function registerPrintSettings(server: FastifyInstance, pool: Pool, auth: ReturnType<typeof createAuth>, root?: string) {
  server.get('/print-settings', { preHandler: auth.authenticate }, (request) =>
    readQueue(pool, (client) => settings(client, auth.currentUser(request).role === 'operator')));

  for (const method of ['POST', 'PUT'] as const) {
    const edit = method === 'PUT';
    for (const resource of ['printers', 'swatches'] as const) {
      const printer = resource === 'printers';
      server.route<{ Params: { id?: string }; Body: { expectedRevision: number } &
        (Omit<Printer, 'id'> | Omit<PrintSwatch, 'id'>) }>({
        method, url: `/${resource}${edit ? '/:id' : ''}`, preHandler: auth.operatorOnly,
        schema: {
          ...(edit && { params: idParams }),
          body: { type: 'object', additionalProperties: false,
            required: ['expectedRevision', 'available', ...(printer ? ['name'] : ['material', 'color', 'hex'])],
            properties: { expectedRevision: revisionSchema, available: { type: 'boolean' },
              ...(printer ? { name: label } : { material: label, color: label, hex: { type: 'string', pattern: '^#[a-fA-F0-9]{6}$' } }),
            },
          },
        },
        async handler(request, reply) {
          try {
            const body = request.body;
            const { value, revision } = await withQueueMutation(pool, body.expectedRevision, async (client) => {
              const result = 'name' in body ? await client.query(edit
                ? 'UPDATE printers SET name=$1, available=$2 WHERE id=$3'
                : 'INSERT INTO printers (name,available) VALUES ($1,$2)',
              [body.name.trim(), body.available, ...(edit ? [request.params.id] : [])])
                : await client.query(edit
                  ? 'UPDATE print_swatches SET material=$1, color=$2, hex=$3, available=$4 WHERE id=$5'
                  : 'INSERT INTO print_swatches (material,color,hex,available) VALUES ($1,$2,$3,$4)',
                [body.material.trim(), body.color.trim(), body.hex, body.available, ...(edit ? [request.params.id] : [])]);
              if (!result.rowCount) throw new RequestError(404, 'Setting not found');
              return settings(client, true);
            });
            return { ...value, revision };
          } catch (error) {
            if (error instanceof Error && 'code' in error && error.code === '23505') {
              return reply.code(409).send({ error: 'That printer or swatch already exists' });
            }
            return errorReply(reply, error);
          }
        },
      });
    }

    server.route<{ Params: { projectId: string; id?: string };
      Body: Pick<PrintOption, 'name' | 'selected' | 'isDefault' | 'variantNote'> & { expectedRevision: number } }>({
      method, url: `/projects/:projectId/print-options${edit ? '/:id' : ''}`, preHandler: auth.operatorOnly,
      schema: {
        params: { type: 'object', properties: { projectId: project, id: idSchema } },
        body: { type: 'object', additionalProperties: false, required: ['name', 'isDefault', 'selected', 'expectedRevision'],
          properties: { name: label, isDefault: { type: 'boolean' }, selected: selectionSchema,
            variantNote: noteSchema, expectedRevision: revisionSchema } },
      },
      async handler(request, reply) {
        const { projectId, id } = request.params;
        const body = request.body;
        try {
          await projectName(pool, projectId, false);
          const selected = normalizedSelection(body.selected);
          const files = await selectionFiles(pool, projectId, selected, false);
          await preflight(root, files);
          const { value, revision } = await withQueueMutation(pool, body.expectedRevision, async (client) => {
            await projectName(client, projectId, true);
            assertUnchanged(files, await selectionFiles(client, projectId, selected, true));
            if (body.isDefault) {
              await client.query('UPDATE print_options SET is_default=false WHERE project_id=$1 AND is_default', [projectId]);
            }
            const result = await client.query<OptionRow>(edit
              ? `UPDATE print_options SET name=$2, is_default=$3, variant_note=$4, selected=$5
                 WHERE project_id=$1 AND id=$6 RETURNING ${optionFields}`
              : `INSERT INTO print_options (project_id,name,is_default,variant_note,selected)
                 VALUES ($1,$2,$3,$4,$5) RETURNING ${optionFields}`,
            [projectId, body.name.trim(), body.isDefault, text(body.variantNote), JSON.stringify(selected), ...(edit ? [id] : [])]);
            if (!result.rowCount) throw new RequestError(404, 'Print option not found');
            return { ...result.rows[0], version: optionVersion(result.rows[0]), available: true };
          });
          return { option: value, revision };
        } catch (error) {
          if (error instanceof Error && 'code' in error && error.code === '23505') {
            return reply.code(409).send({ error: 'Choose a unique option name for this project' });
          }
          return errorReply(reply, error);
        }
      },
    });
  }

  server.get<{ Params: { projectId: string } }>('/projects/:projectId/print-options', {
    preHandler: auth.authenticate,
  }, async (request, reply) => {
    const { projectId } = request.params;
    if (!isProjectId(projectId)) return reply.code(400).send({ error: 'Invalid project ID' });
    const showFiles = fileAccess(auth.currentUser(request));
    return readQueue(pool, async client => {
      const revision = await queueRevision(client);
      const result = await client.query<OptionRow & { available: boolean }>(
        `SELECT ${optionFields}, NOT EXISTS (
          SELECT 1 FROM jsonb_to_recordset(o.selected) AS s("assetId" uuid, "versionId" uuid)
          WHERE NOT EXISTS (
            SELECT 1 FROM assets a JOIN asset_versions v ON v.asset_id=a.id AND v.id=a.current_version_id
            JOIN projects p ON p.id=a.project_id
            WHERE a.id=s."assetId" AND v.id=s."versionId" AND a.project_id=o.project_id
              AND p.storage_kind='managed' AND a.storage_kind='managed' AND a.kind IN ('mesh','source','print')
              AND p.missing_at IS NULL AND a.missing_at IS NULL AND v.missing_at IS NULL
          )
        ) AS available FROM print_options o WHERE project_id=$1 ORDER BY is_default DESC, name`, [projectId],
      );
      return { revision, items: result.rows.map(option => ({
        ...option, version: optionVersion(option), ...(!showFiles && { selected: [], variantNote: null }),
      })) };
    });
  });
}
