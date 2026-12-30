import { createHash, randomUUID } from 'node:crypto';
import type { Stats } from 'node:fs';
import { lstat, unlink } from 'node:fs/promises';
import { dirname, join, posix } from 'node:path';
import { Readable } from 'node:stream';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { PoolClient } from 'pg';
import { transaction } from '@print-pantry/db';
import { isProjectId, projectIdPattern, type ScadCatalog, type ScadGenerator, type ScadInput, type ScadPreview,
  type ScadGuidance, type ScadSelection } from '@print-pantry/contracts';
import type { createAuth, User } from './auth.js';
import { openManagedFile, validateRelativePath } from './files.js';
import { IntakeError } from './import-storage.js';
import { putVerifiedFile } from './library-publication.js';
import { generatedTriangles } from './mesh-preview.js';
import { renderColorMask } from './mesh-render.js';
import { meshResponse, singleColor } from './mesh-response.js';
import { createPreviewLimiter } from './preview-limit.js';
import { choiceVersion, errorReply, idParams, idSchema, RequestError, type Connection, type Pool } from './print-core.js';
import { projectName } from './print-files.js';
import { parseScadFields, scadDefines, validateScadValues } from './scad-parameters.js';
import { rendererVersion, renderScad } from './scad-render.js';

type Rule = Pick<ScadGenerator, 'id' | 'name' | 'exposed' | 'presets'> & { guidance?: ScadGuidance[] };
type Approved = Rule & { versions: string[]; renderer: string };
type Config = { rules: Approved[] };
type Source = {
  id: string; version: string; path: string; relative_path: string;
  size_bytes: string; mtime_ms: string; content_hash: string; missing: boolean;
};
type Generated = ScadPreview & {
  owner: string; projectId: string; key: string; bytes: Buffer; revision: string;
  customization: ScadSelection & { generatorId: string; renderer: string; versions: string[] };
};
export type PinnedDesign = { assetId: string; versionId: string; customization: Generated['customization'] };
const base = '/projects/:projectId/customizers';
const params = { type: 'object', required: ['projectId'], properties: { projectId: { type: 'string', pattern: projectIdPattern } } };
const revision = { type: 'string', pattern: '^[a-f0-9]{64}$' };
const values = { type: 'object', maxProperties: 64, additionalProperties: {
  type: ['number', 'boolean', 'string'], maxLength: 256,
} };
const name = { type: 'string', pattern: '\\S', maxLength: 80 };
const stale = () => new RequestError(409, 'The design or its options changed. Reload and generate a new preview.');

async function inventory(client: Connection, projectId: string) {
  if (!isProjectId(projectId)) throw new RequestError(400, 'Invalid project ID.');
  const { rows: [project] } = await client.query<{ scad: Config | null }>(
    `SELECT scad FROM projects WHERE id=$1 AND storage_kind='managed' AND missing_at IS NULL`, [projectId]);
  if (!project) throw new RequestError(404, 'Project unavailable.');
  const { rows } = await client.query<Source>(`SELECT a.id, a.current_version_id AS version, a.project_relative_path AS path,
      a.relative_path,a.size_bytes,a.mtime_ms,v.content_hash,
      (a.missing_at IS NOT NULL OR v.id IS NULL OR v.missing_at IS NOT NULL OR v.size_bytes<>a.size_bytes) AS missing
    FROM assets a LEFT JOIN asset_versions v ON v.id=a.current_version_id AND v.asset_id=a.id
    WHERE a.project_id=$1 AND a.storage_kind='managed' AND a.retired_at IS NULL
      AND lower(a.extension) IN ('.scad','.svg','.dxf','.dat','.stl') ORDER BY a.id LIMIT 257`, [projectId]);
  if (rows.length > 256) throw new RequestError(413, 'Too many design files. Use a smaller project.');
  const source = choiceVersion(rendererVersion, rows.map(({ id, version, path, content_hash, missing }) =>
    [id, version, path, content_hash, missing]));
  const versions = new Set(rows.filter(f => !f.missing).map(f => f.version));
  const rules = project.scad?.rules.filter(rule => rule.renderer === rendererVersion &&
    rule.versions.every(version => versions.has(version))) ?? [];
  return { rules, rows, sourceRevision: source, revision: choiceVersion(source, project.scad) };
}

async function readSource(root: string | undefined, file: Source) {
  validateRelativePath(file.path);
  if (file.missing) throw stale();
  const handle = await openManagedFile(root, file);
  try {
    const bytes = Buffer.alloc(Number(file.size_bytes));
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== bytes.length || createHash('sha256').update(bytes).digest('hex') !== file.content_hash) throw stale();
    return bytes;
  } finally { await handle.close(); }
}

async function inputsFor(root: string | undefined, entry: Source, rows: Source[]) {
  const inputs = new Set([entry]);
  const files: { path: string; bytes: Buffer }[] = [];
  let total = 0;
  for (const input of inputs) {
    total += Number(input.size_bytes);
    if (total > 8 * 1024 ** 2 || inputs.size > 64) throw new RequestError(413, 'Use at most 64 design files totaling 8 MiB.');
    const bytes = await readSource(root, input);
    files.push({ path: input.path, bytes });
    if (!/\.scad$/i.test(input.path)) continue;
    // Stage only literal project-local references. Missing runtime inputs fail in the renderer.
    const references = /\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|\b(?:include|use)\s*<([^>]+)>|\b(?:import|surface)\s*\(\s*(?:file\s*=\s*)?"([^"]+)"|"(?:\\.|[^"\\])*"/g;
    for (const match of bytes.toString('utf8').matchAll(references)) {
      const relative = match[1] ?? match[2];
      if (!relative || posix.isAbsolute(relative)) continue;
      const path = posix.join(dirname(input.path), relative);
      const dependency = rows.find(f => f.path === path);
      if (dependency) inputs.add(dependency);
    }
  }
  return { files, versions: [...inputs].map(f => f.version) };
}

async function generator(root: string | undefined, file: Source, rule?: Rule): Promise<ScadGenerator> {
  if (Number(file.size_bytes) > 512 * 1024) throw new RequestError(413, 'Generator exceeds 512 KiB.');
  const fields = parseScadFields((await readSource(root, file)).toString('utf8'));
  for (const { key, unit, hint } of rule?.guidance ?? []) {
    const field = fields.find(f => f.key === key);
    if (field) Object.assign(field, { unit, hint });
  }
  const name = file.path.split('/').pop()!.replace(/\.scad$/i, '').replace(/[_-]+/g, ' ').trim().slice(0, 80);
  return { id: file.id, name: rule?.name ?? name, fields, enabled: !!rule,
    exposed: rule?.exposed ?? [], presets: rule?.presets ?? [] };
}

function exposedFields(item: ScadGenerator) {
  return item.fields.filter(field => item.exposed.includes(field.key));
}

function checkRule(item: ScadGenerator, rule: Rule): Rule {
  const fields = exposedFields({ ...item, exposed: rule.exposed });
  if (!fields.length || fields.length !== rule.exposed.length) throw new RequestError(400, 'Choose valid, distinct parameters.');
  const guided = new Set<string>();
  const guidance = (rule.guidance ?? []).map(({ key, unit, hint }) => {
    const field = fields.find(f => f.key === key);
    if (!field || guided.has(key) || (unit && typeof field.defaultValue !== 'number')) {
      throw new RequestError(400, 'Use one hint per editable field and units only for numbers.');
    }
    guided.add(key);
    return { key, unit: unit?.trim() || undefined, hint: hint?.trim() || undefined };
  });
  if (rule.presets.filter(p => p.recommended).length > 1) throw new RequestError(400, 'Recommend only one preset.');
  const used = new Set<string>();
  const presets = rule.presets.map(preset => {
    const name = preset.name.trim();
    if (used.has(name.toLowerCase())) throw new RequestError(400, 'Use a different name for each preset.');
    used.add(name.toLowerCase());
    return { name, values: validateScadValues(fields, preset.values), ...(preset.recommended && { recommended: true }) };
  });
  return { id: item.id, name: rule.name.trim(), exposed: rule.exposed, presets, guidance };
}

export function registerScad(server: FastifyInstance, pool: Pool, auth: ReturnType<typeof createAuth>, root?: string) {
  const render = createPreviewLimiter(1, 3);
  const display = createPreviewLimiter(2, 6);
  const cache = new Map<string, Generated>();
  function find(id: string, user: User) {
    const entry = cache.get(id);
    if (!entry || entry.owner !== user.id || Date.parse(entry.expiresAt) <= Date.now()) {
      throw new RequestError(410, 'Preview expired. Update the preview and try again.');
    }
    return entry;
  }
  function failure(reply: FastifyReply, error: unknown) {
    if (error instanceof IntakeError) return reply.code(error.status).send({ error: 'Generated file storage unavailable. Check the library.' });
    return errorReply(reply, error);
  }
  type Params = { projectId: string };
  server.get<{ Params: Params }>(base, { preHandler: auth.authenticate, schema: { params } }, async (req, reply) => {
    try {
      const operator = auth.currentUser(req).role === 'operator';
      const data = await transaction(pool, client => inventory(client, req.params.projectId), true);
      const generators: ScadGenerator[] = [];
      for (const file of data.rows.filter(f => /\.scad$/i.test(f.path))) {
        const rule = data.rules.find(r => r.id === file.id);
        if (!operator && !rule) continue;
        try {
          const item = await generator(root, file, rule);
          if (!operator) item.fields = exposedFields(item);
          generators.push(item);
        } catch (error) {
          if (!(error instanceof RequestError) || !operator) throw error;
          generators.push({ id: file.id, name: file.path, enabled: false, exposed: [], fields: [], presets: [], issue: error.message });
        }
      }
      return { revision: data.revision, ...(operator && { sourceRevision: data.sourceRevision }), generators } satisfies ScadCatalog;
    } catch (error) { return failure(reply, error); }
  });
  server.put<{ Params: Params; Body: Rule & { revision: string; enabled: boolean } }>(base, {
    preHandler: auth.operatorOnly, bodyLimit: 128 * 1024, schema: { params, body: {
      type: 'object', additionalProperties: false, required: ['id', 'revision', 'name', 'enabled', 'exposed', 'presets'],
      properties: { id: idSchema, revision, name, enabled: { type: 'boolean' },
        exposed: { type: 'array', maxItems: 64, uniqueItems: true, items: { type: 'string', maxLength: 64 } },
        guidance: { type: 'array', maxItems: 64, items: { type: 'object', additionalProperties: false,
          required: ['key'], properties: { key: { type: 'string', maxLength: 64 },
            unit: { type: 'string', maxLength: 12 }, hint: { type: 'string', maxLength: 160 } } } },
        presets: { type: 'array', maxItems: 12, items: { type: 'object', additionalProperties: false,
          required: ['name', 'values'], properties: { name, values, recommended: { type: 'boolean' } } } } },
    } },
  }, async (req, reply) => {
    const { projectId } = req.params;
    try {
      if (!isProjectId(projectId)) throw new RequestError(400, 'Invalid project ID.');
      return await transaction(pool, async client => {
        await client.query('SELECT id FROM projects WHERE id=$1 FOR UPDATE', [projectId]);
        const data = await inventory(client, projectId);
        if (req.body.revision !== data.revision) throw stale();
        const file = data.rows.find(f => f.id === req.body.id && /\.scad$/i.test(f.path));
        if (!file) throw stale();
        const rules = data.rules.filter(r => r.id !== file.id);
        if (req.body.enabled) {
          const rule = checkRule(await generator(root, file), req.body);
          const { versions } = await inputsFor(root, file, data.rows);
          rules.push({ ...rule, versions, renderer: rendererVersion });
        }
        await client.query('UPDATE projects SET scad=$2 WHERE id=$1', [projectId, { rules }]);
        return { enabled: req.body.enabled };
      });
    } catch (error) { return failure(reply, error); }
  });

  server.post<{ Params: Params; Body: ScadInput }>(`${base}/preview`, {
    preHandler: auth.authenticate, bodyLimit: 32 * 1024, schema: { params, body: {
      type: 'object', additionalProperties: false, required: ['revision', 'generatorId', 'values'],
      properties: { revision, generatorId: idSchema, values },
    } },
  }, async (req, reply) => {
    const { projectId } = req.params, owner = auth.currentUser(req).id;
    try {
      return await render(async (): Promise<ScadPreview> => {
        const data = await transaction(pool, client => inventory(client, projectId), true);
        if (req.body.revision !== data.revision) throw stale();
        const rule = data.rules.find(r => r.id === req.body.generatorId);
        const file = data.rows.find(f => f.id === rule?.id);
        if (!file || !rule) throw new RequestError(404, 'Choose an enabled design.');
        const item = await generator(root, file, rule);
        const selected = validateScadValues(exposedFields(item), req.body.values);
        const approved = choiceVersion(rule);
        const key = choiceVersion(owner, projectId, approved, selected);
        for (const [id, entry] of cache) {
          if (Date.parse(entry.expiresAt) <= Date.now()) cache.delete(id);
          else if (entry.key === key) return { id, dimensions: entry.dimensions, expiresAt: entry.expiresAt };
        }
        const { files, versions } = await inputsFor(root, file, data.rows);
        if (choiceVersion(versions) !== choiceVersion(rule.versions)) throw stale();
        const bytes = await renderScad(file.path, files, scadDefines(selected));
        const { dimensions } = generatedTriangles(bytes);
        const id = randomUUID(), expiresAt = new Date(Date.now() + 30 * 60_000).toISOString();
        const entry: Generated = { id, owner, projectId, key, bytes, dimensions, revision: approved, expiresAt,
          customization: { name: item.name, values: selected, generatorId: file.id, renderer: rendererVersion, versions } };
        let used = bytes.length;
        for (const cached of cache.values()) used += cached.bytes.length;
        while (cache.size >= 64 || used > 64 * 1024 ** 2) {
          const oldest = cache.values().next().value!;
          cache.delete(oldest.id);
          used -= oldest.bytes.length;
        }
        cache.set(id, entry);
        return { id, dimensions, expiresAt };
      });
    } catch (error) { return failure(reply, error); }
  });

  type View = 'front' | 'back' | 'top' | 'bottom';
  server.get<{ Params: { id: string }; Querystring: { view?: View } }>('/customizations/:id/preview', {
    preHandler: auth.authenticate, schema: { params: idParams, querystring: { type: 'object', additionalProperties: false,
      properties: { view: { type: 'string', enum: ['front', 'back', 'top', 'bottom'] } } } },
  }, async (req, reply) => {
    try {
      return await display(async () => {
        const { triangles, dimensions: [width, depth, height] } = generatedTriangles(find(req.params.id, auth.currentUser(req)).bytes);
        const flat = height < Math.min(width, depth) * .3;
        const view = req.query.view ?? (flat ? 'top' : 'front');
        const mask = await renderColorMask(triangles, Array(triangles.length).fill(0), view, flat && (view === 'top' || view === 'bottom'));
        return { view, mask: mask.toString('base64'), palette: [{ ...singleColor, suggested: true }] };
      });
    } catch (error) { return failure(reply, error); }
  });
  server.get<{ Params: { id: string } }>('/customizations/:id/geometry', {
    preHandler: auth.sourceFilesOnly, schema: { params: idParams },
  }, async (req, reply) => {
    try {
      const result = await display(async () => {
        const { triangles } = generatedTriangles(find(req.params.id, auth.currentUser(req)).bytes);
        return meshResponse(req, reply).encode({ triangles, sampled: false });
      });
      return meshResponse(req, reply).send(result);
    } catch (error) { return failure(reply, error); }
  });
  server.get<{ Params: { id: string } }>('/customizations/:id/download', {
    preHandler: auth.sourceFilesOnly, schema: { params: idParams },
  }, async (req, reply) => {
    try {
      const entry = find(req.params.id, auth.currentUser(req));
      return reply.type('model/stl').header('Content-Disposition', 'attachment; filename="custom.stl"').send(entry.bytes);
    } catch (error) { return failure(reply, error); }
  });

  return async (client: PoolClient, user: User, projectId: string, previewId: string) => {
    const entry = find(previewId, user);
    if (entry.projectId !== projectId) throw stale();
    if (!root) throw new RequestError(503, 'Managed library unavailable.');
    // Different submission keys may intentionally reuse the same preview. Serialize only that file.
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 98423))', [previewId]);
    async function checkApproval(lock: boolean) {
      if (lock) await projectName(client, projectId, true);
      const rule = (await inventory(client, projectId)).rules.find(r => r.id === entry.customization.generatorId);
      if (!rule || choiceVersion(rule) !== entry.revision) throw stale();
    }
    await checkApproval(false);
    const hash = createHash('sha256').update(entry.bytes).digest('hex');
    const path = `generated/${projectId}/${previewId}/custom.stl`;
    // Retired assets are available to pinned requests, never added to the current project tree.
    const prior = await client.query<{ id: string; current_version_id: string }>(
      `SELECT id,current_version_id FROM assets WHERE relative_path=$1 AND storage_kind='managed'
        AND project_id=$2 AND retired_at IS NOT NULL AND content_hash=$3`, [path, projectId, hash]);
    const absolute = join(root, path);
    let created: Stats | undefined;
    async function rollback() {
      if (!created || prior.rows.length) return;
      const current = await lstat(absolute);
      if (current.dev === created.dev && current.ino === created.ino) await unlink(absolute);
    }
    let stats: Stats;
    try {
      await putVerifiedFile(root, path, Readable.from([entry.bytes]), entry.bytes.length, hash, identity => { created = identity; });
      stats = await lstat(absolute);
    } catch (error) {
      await rollback();
      if (error instanceof IntakeError) throw new RequestError(error.status, 'Generated file storage unavailable. Check the library.');
      throw error;
    }
    async function register(): Promise<PinnedDesign> {
      find(previewId, user);
      await checkApproval(true);
      if (prior.rows.length) {
        return { assetId: prior.rows[0].id, versionId: prior.rows[0].current_version_id, customization: entry.customization };
      }
      const assetId = randomUUID(), versionId = randomUUID();
      const filename = `Custom-${previewId.slice(0, 8)}.stl`;
      const mtime = Math.trunc(stats.mtimeMs);
      await client.query(`INSERT INTO assets (id, project_id, storage_kind, relative_path, project_relative_path,
      name, kind, extension, size_bytes, mtime_ms, inode, device, content_hash, retired_at)
      VALUES ($1,$2,'managed',$3,$4,$4,'mesh','.stl',$5,$6,$7,$8,$9,now())`,
      [assetId, projectId, path, filename, stats.size, mtime, stats.ino, stats.dev, hash]);
      await client.query('INSERT INTO asset_versions (id,asset_id,content_hash,size_bytes,mtime_ms) VALUES ($1,$2,$3,$4,$5)',
        [versionId, assetId, hash, stats.size, mtime]);
      await client.query('UPDATE assets SET current_version_id=$2 WHERE id=$1', [assetId, versionId]);
      return { assetId, versionId, customization: entry.customization };
    }
    return { register, rollback };
  };
}
