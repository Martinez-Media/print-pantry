import { isProjectId, projectIdPattern, type Printer, type PrintOption, type PrintSettings,
  type AmsSwatch, type PrinterStatus, type PrintSwatch } from '@print-pantry/contracts';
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
  const swatches = (await client.query<PrintSwatch>('SELECT * FROM print_swatches WHERE $1 OR available ORDER BY material, color', [operator])).rows;
  const printers = operator ? (await client.query<Printer>('SELECT * FROM printers ORDER BY name')).rows : [];
  return { revision, swatches: swatches.map(s => ({ ...s, version: swatchVersion(s) })), printers };
}

export function registerPrinterActions(server: FastifyInstance, pool: Pool, auth: ReturnType<typeof createAuth>,
  observe: (printerId: string) => PrinterStatus | undefined) {
  const guard = { preHandler: auth.operatorOnly };
  server.delete<{ Params: { id: string }; Body: { expectedRevision: number } }>('/printers/:id', {
    ...guard, schema: { params: idParams, body: { type: 'object', required: ['expectedRevision'],
      additionalProperties: false, properties: { expectedRevision: revisionSchema } } },
  }, async (request, reply) => {
    const id = request.params.id.toLowerCase();
    try {
      const { value, revision } = await withQueueMutation(pool, request.body.expectedRevision, async client => {
        if (observe(id)) throw new RequestError(409, 'Remove this printer from server monitoring and restart the app before deleting it.');
        const assigned = await client.query(`SELECT 1 FROM print_requests WHERE printer->>'id'=$1
          AND status IN ('queued','printing') UNION ALL SELECT 1 FROM print_attempts
          WHERE printer_id=$1::uuid AND status='printing' LIMIT 1`, [id]);
        if (assigned.rowCount) throw new RequestError(409, 'Unassign queued work or finish the active print before deleting this printer.');
        // Completed attempts keep their original printer snapshot, not a live assignment.
        await client.query("UPDATE print_attempts SET printer_id=NULL WHERE printer_id=$1 AND status IN ('completed','failed')", [id]);
        const removed = await client.query('DELETE FROM printers WHERE id=$1', [id]);
        if (!removed.rowCount) throw new RequestError(404, 'Printer not found.');
        return settings(client, true);
      });
      return { ...value, revision };
    } catch (error) { return errorReply(reply, error); }
  });

  server.post<{ Params: { id: string }; Body: { expectedRevision: number; swatches: AmsSwatch[] } }>(
    '/printers/:id/swatches', { ...guard, schema: { params: idParams, body: {
      type: 'object', additionalProperties: false, required: ['expectedRevision', 'swatches'],
      properties: { expectedRevision: revisionSchema, swatches: { type: 'array', minItems: 1, maxItems: 16, items: {
        type: 'object', additionalProperties: false, required: ['unit', 'slot', 'material', 'hex', 'color', 'available'],
        properties: {
          unit: { type: 'integer', minimum: 1, maximum: 4 }, slot: { type: 'integer', minimum: 1, maximum: 4 },
          material: label, hex: { type: 'string', pattern: '^#[a-fA-F0-9]{6}$' }, color: label, available: { type: 'boolean' },
        },
      } } },
    } } }, async (request, reply) => {
      const { expectedRevision, swatches } = request.body;
      try {
        const { value, revision } = await withQueueMutation(pool, expectedRevision, async client => {
          const current = await settings(client, true);
          const printer = observe(request.params.id.toLowerCase());
          if (printer?.connection !== 'receiving' || !current.printers.some(p => p.id === printer.printerId)) {
            throw new RequestError(409, 'No current AMS report. Refresh the printer and try again.');
          }
          const colors = new Set(current.swatches.map(s => `${s.material}:${s.hex}`.toLowerCase()));
          for (const swatch of swatches) {
            const slot = printer.slots.find(s => s.unit === swatch.unit && s.slot === swatch.slot);
            if (slot?.state !== 'loaded' || !slot.material || !slot.color ||
                slot.material !== swatch.material || slot.color !== swatch.hex.toUpperCase()) {
              throw new RequestError(409, 'A spool changed or its details expired. Refresh the AMS and review your choices.');
            }
            const key = `${slot.material}:${slot.color}`.toLowerCase();
            if (colors.has(key)) throw new RequestError(409, 'That material and color are already in the palette. Refresh and review your choices.');
            colors.add(key);
          }
          for (const s of swatches) {
            await client.query('INSERT INTO print_swatches (material,color,hex,available) VALUES ($1,$2,$3,$4)',
              [s.material, s.color.trim(), s.hex.toUpperCase(), s.available]);
          }
          return settings(client, true);
        });
        return { ...value, revision };
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === '23505') {
          return reply.code(409).send({ error: 'Choose a different color name for this material. No swatches were added.' });
        }
        return errorReply(reply, error);
      }
    });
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
              ...(printer ? { name: label, model: { type: 'string', enum: ['x1c', 'other'] } }
                : { material: label, color: label, hex: { type: 'string', pattern: '^#[a-fA-F0-9]{6}$' } }),
            },
          },
        },
        async handler(request, reply) {
          try {
            const body = request.body;
            const { value, revision } = await withQueueMutation(pool, body.expectedRevision, async (client) => {
              // Only legacy creates lack an explicit model. Renames must never change export capabilities.
              const result = 'name' in body
                ? edit
                  ? await client.query('UPDATE printers SET name=$1, available=$2, model=coalesce($3,model) WHERE id=$4',
                    [body.name.trim(), body.available, body.model, request.params.id])
                  : await client.query('INSERT INTO printers (name,available,model) VALUES ($1,$2,$3)',
                    [body.name.trim(), body.available, body.model ?? (/\bX1\s*(?:C|Carbon)\b/i.test(body.name) ? 'x1c' : 'other')])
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
            WHERE a.id=s."assetId" AND v.id=s."versionId" AND a.project_id=o.project_id AND a.retired_at IS NULL
              AND p.storage_kind='managed' AND a.storage_kind='managed' AND a.kind IN ('mesh','source','print')
              AND p.missing_at IS NULL AND a.missing_at IS NULL AND v.missing_at IS NULL
          )
        ) AS available FROM print_options o WHERE project_id=$1 ORDER BY is_default DESC, name`, [projectId],
      );
      return { revision, items: result.rows.map(option => ({
        ...option, version: optionVersion(option), ...(!showFiles && { selected: [], variantNote: null,
          models: option.available ? option.selected.map(({ assetId, versionId }) => ({ id: assetId, versionId })) : [] }),
      })) };
    });
  });
}
