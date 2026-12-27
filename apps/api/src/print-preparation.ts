import type { FastifyInstance } from 'fastify';
import type { FileHandle } from 'node:fs/promises';
import type { PrintPreparation, PrinterStatus } from '@print-pantry/contracts';
import type { createAuth, User } from './auth.js';
import type { registerCatalog } from './catalog.js';
import { choiceVersion, errorReply, idParams, readQueue, RequestError, type Pool } from './print-core.js';
import { detail } from './requests.js';
import { requestFiles } from './print-files.js';
import { openManagedFile } from './files.js';
import { IntakeError } from './import-storage.js';
import { createPreviewLimiter } from './preview-limit.js';
import { studioExport } from './studio-export.js';

const path = '/requests/:id/preparation';
type Profile = { revision: string; nozzle: number; layerHeight: number; confirm: true; colors?: string[] };

export function registerPreparation(server: FastifyInstance, pool: Pool, auth: ReturnType<typeof createAuth>,
  root: string | undefined, palette: ReturnType<typeof registerCatalog>, observe: (id: string) => PrinterStatus | undefined) {
  const limit = createPreviewLimiter(1, 2);
  async function review(id: string, user: User) {
    const { request, pinned } = await readQueue(pool, async client => {
      const request = await detail(client, user, id);
      if (request.status !== 'queued' || !request.printer) throw new RequestError(409, 'Approve and assign a printer first.');
      const active = await client.query('SELECT 1 FROM printers WHERE id=$1 AND name=$2 AND available', [request.printer.id, request.printer.name]);
      if (!active.rowCount) throw new RequestError(409, 'Choose an available printer first.');
      return { request, pinned: await requestFiles(client, id, false) };
    });
    const printer = request.printer!;
    const quality = request.detail ?? 'operator';
    const warnings = new Set<string>();
    const files: PrintPreparation['files'] = [];
    const supported = pinned.files.length <= 16 && pinned.files.reduce((sum, file) => sum + Number(file.size_bytes), 0) <= 64 * 1024 ** 2 &&
      (pinned.files.every(f => f.extension.toLowerCase() === '.stl') ||
        (pinned.files.length === 1 && pinned.files[0].extension.toLowerCase() === '.3mf' && pinned.files[0].count === 1));
    if (!supported) warnings.add('Prepare one Bambu project or up to 16 STL files (64 MiB total). Duplicate 3MF sets in Studio.');
    const status = observe(printer.id);
    if (status?.connection !== 'receiving') warnings.add('No fresh filament report. Confirm loaded spools in Studio.');
    if (request.quantity > 1) warnings.add(`Prepare one set, then print ${request.quantity} copies in Studio.`);
    if (request.preference?.kind === 'special') warnings.add(`Special request: ${request.preference.description}`);
    const x1c = /\bX1\s*(?:C|Carbon)\b/i.test(printer.name);
    if (!x1c) warnings.add('Prepared projects currently require a Bambu X1C printer. Choose the correct printer in Studio.');
    let canExport = supported && x1c;
    if (supported) for (const file of pinned.files) {
      const selection = request.selected.find(s => s.assetId === file.id)!;
      const parts = await palette(pool, file.id, file.version_id, request.projectId);
      if (!parts) throw new RequestError(409, 'The model changed. Review the original version.');
      if (selection.colors?.some(c => parts[c.slot]?.hex !== c.original || parts[c.slot].label !== c.label)) {
        throw new RequestError(409, 'Model color assignments changed. Review the original version.');
      }
      const slots = parts.map((part, slot) => {
        const override = selection.colors?.find(c => c.slot === slot);
        const swatch = override ? override.swatch : request.swatch;
        const material = swatch?.material ?? part.material ?? request.material ?? 'PLA';
        if (!swatch && !part.material && !request.material) warnings.add('No material was specified for some parts. Confirm Generic PLA in Studio.');
        const hex = override?.hex ?? swatch?.hex ?? part.hex;
        if (material.toUpperCase() === 'PETG-CF') warnings.add('Use the Bambu PETG-CF profile with a hardened 0.4 mm nozzle. Verify the spool in Studio.');
        const needsColor = !swatch && (!override || override.keepOriginal) &&
          (file.extension.toLowerCase() === '.stl' || part.suggested);
        if (part.material && material && part.material.toUpperCase() !== material.toUpperCase()) {
          warnings.add(`The source uses ${part.material}, not ${material}. Choose a compatible filament profile in Studio.`);
          canExport = false;
        }
        if (override && !swatch && !override.keepOriginal) warnings.add('Custom colors are special requests. Confirm availability before slicing.');
        const match = !needsColor && status?.connection === 'receiving' && material && status.slots.find(s => s.state === 'loaded' &&
          s.material?.toUpperCase() === material.toUpperCase() && s.color?.toUpperCase() === hex.toUpperCase());
        return { slot, label: part.label, material, hex, ...(needsColor && { needsColor: true }),
          ams: match ? { unit: match.unit, slot: match.slot } : null };
      });
      files.push({ assetId: file.id, name: selection.name, slots });
    }
    const plan: PrintPreparation = {
      files, printer, detail: quality, warnings: [...warnings], canExport, jobName: `PP-${id.slice(0, 8)}`,
      nozzle: quality === 'ultra' ? .2 : .4,
      layerHeight: quality === 'ultra' ? .08 : quality === 'standard' ? .2 : quality === 'fine' ? .12 : .16,
      revision: choiceVersion(user.id, request.id, pinned, printer.id, files, quality, [...warnings], canExport),
    };
    return { plan, pinned };
  }
  server.get<{ Params: { id: string } }>(path, { preHandler: auth.operatorOnly, schema: { params: idParams } }, async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    try { return await limit(async () => (await review(req.params.id, auth.currentUser(req))).plan); }
    catch (error) { return errorReply(reply, error); }
  });
  server.post<{ Params: { id: string }; Body: Profile }>(path, {
    preHandler: auth.operatorOnly, schema: { params: idParams, body: {
      type: 'object', additionalProperties: false, required: ['revision', 'nozzle', 'layerHeight', 'confirm'],
      properties: { revision: { type: 'string', pattern: '^[a-f0-9]{64}$' }, nozzle: { type: 'number', enum: [.2, .4] },
        layerHeight: { type: 'number' }, confirm: { const: true },
        colors: { type: 'array', maxItems: 1024, items: { type: 'string', pattern: '^#[a-fA-F0-9]{6}$' } } },
    } },
  }, async (req, reply) => {
    const { revision, nozzle, layerHeight } = req.body;
    if (!(nozzle === .2 ? [.06, .08, .1] : [.08, .12, .16, .2, .24, .28]).includes(layerHeight)) {
      return reply.code(400).send({ error: 'Choose a compatible nozzle and layer height.' });
    }
    try {
      return await limit(async () => {
        const actor = auth.currentUser(req);
        const { plan, pinned } = await review(req.params.id, actor);
        if (plan.revision !== revision || !plan.canExport) throw new RequestError(409, 'Review the current preparation before downloading.');
        const colors = req.body.colors ?? [];
        if (colors.length !== plan.files.flatMap(f => f.slots).filter(s => s.needsColor).length) {
          throw new RequestError(400, 'Choose a color for each uncolored part.');
        }
        let nextColor = 0;
        const handles: FileHandle[] = [];
        try {
          const files = [];
          for (const [i, file] of pinned.files.entries()) {
            const handle = await openManagedFile(root, file);
            handles.push(handle);
            files.push({ handle, name: file.name, size: Number(file.size_bytes), count: file.count,
              colors: plan.files[i].slots.map(s => s.needsColor ? { ...s, hex: colors[nextColor++] } : s) });
          }
          const bytes = await studioExport(files, { nozzle, layerHeight, jobName: plan.jobName });
          if ((await review(req.params.id, actor)).plan.revision !== revision) throw new RequestError(409, 'The print or filament changed.');
          return reply.header('Cache-Control', 'private, no-store').header('Content-Disposition', `attachment; filename="${plan.jobName}.3mf"`)
            .type('model/3mf').send(bytes);
        } finally { await Promise.all(handles.map(handle => handle.close())); }
      });
    } catch (error) {
      if (error instanceof IntakeError) return reply.code(error.status).send({ error: error.message });
      return errorReply(reply, error);
    }
  });
}
