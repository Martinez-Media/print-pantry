import type { FastifyBaseLogger } from 'fastify';
import type { createPool } from '@print-pantry/db';
import { InvalidMeshError } from './mesh-preview.js';
import { Invalid3mfError } from '@print-pantry/indexer';

export type PreviewWorker = ReturnType<typeof createPreviewWorker>;

const priorityLimit = 512;
const pageSize = 64;

export function createPreviewWorker(pool: ReturnType<typeof createPool>) {
  return previewQueue(async cursor => {
    // Migration activation deliberately preserves project metadata. Include
    // its journal time when recovering recent publications after a restart.
    const { rows } = cursor === undefined
      ? await pool.query<{ id: string }>(`SELECT p.id FROM projects p LEFT JOIN (
          SELECT mp.project_id, max(m.updated_at) AS activated FROM library_migration_projects mp
          JOIN library_migrations m ON m.id=mp.migration_id WHERE mp.status='activated' GROUP BY mp.project_id
        ) migration ON migration.project_id=p.id
        WHERE p.storage_kind='managed' AND p.missing_at IS NULL
        ORDER BY greatest(p.updated_at,migration.activated) DESC,p.id DESC LIMIT $1`, [priorityLimit])
      : await pool.query<{ id: string }>(`SELECT id FROM projects
          WHERE storage_kind='managed' AND missing_at IS NULL AND id > $1::bigint ORDER BY id LIMIT $2`,
        [cursor, pageSize]);
    return rows.map(row => row.id);
  });
}

export function previewQueue(list: (cursor?: string) => Promise<string[]>) {
  const queued = new Set<string>();
  let cursor: string | undefined;
  let page: string[] = [];
  let scanning = false;
  const recent = new Set<string>();
  let timer: NodeJS.Timeout | undefined;
  let active: Promise<void> | undefined;
  let run: (() => Promise<void>) | undefined;
  let rescan = false;
  let retry: { id?: string; publication: boolean; failures: number } | undefined;

  function scan() {
    cursor = undefined;
    page = [];
    scanning = true;
    recent.clear();
  }

  function schedule(delay: number) {
    if (!run || timer || active) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (!run) return;
      active = run().finally(() => {
        active = undefined;
        if (rescan) { scan(); rescan = false; }
        if (queued.size || page.length || scanning) schedule(retry ? 250 * 2 ** retry.failures : 25);
      });
    }, delay);
    timer.unref();
  }

  return {
    enqueue(id: string) {
      if (queued.size >= priorityLimit && !queued.has(id)) {
        queued.delete(queued.values().next().value!);
        rescan = true;
      }
      queued.add(id);
      schedule(0);
    },
    start(warm: (id: string, backfill: boolean) => Promise<void>, full: () => boolean, log: Pick<FastifyBaseLogger, 'warn'>) {
      if (run) return;
      scan();
      run = async () => {
        let id = queued.values().next().value;
        const publication = id !== undefined;
        try {
          if (!publication) {
            if (!page.length && scanning) {
              if (cursor !== undefined && full()) { scanning = false; return; }
              const ids = await list(cursor);
              if (cursor === undefined) {
                for (const value of ids) recent.add(value);
                page = ids;
                scanning = ids.length === priorityLimit;
                cursor = '0';
              } else {
                page = ids.filter(value => !recent.has(value));
                scanning = ids.length === pageSize;
                cursor = ids.at(-1);
              }
            }
            id = page[0];
          }
          if (id) await warm(id, !publication && !recent.has(id));
        } catch (err) {
          const failures = retry && retry.id === id && retry.publication === publication ? retry.failures : 0;
          if (!(err instanceof InvalidMeshError || err instanceof Invalid3mfError) && failures < 3) {
            retry = { id, publication, failures: failures + 1 };
            log.warn({ err, projectId: id, failures: retry.failures }, 'Retrying background preview');
            return;
          }
          log.warn({ err, projectId: id }, 'Background preview unavailable; the next request can retry');
          if (!id) scanning = false;
        }
        retry = undefined;
        if (publication && id) queued.delete(id);
        else if (id) page.shift();
      };
      schedule(0);
    },
    async stop() {
      run = undefined;
      clearTimeout(timer);
      timer = undefined;
      await active;
      queued.clear();
      recent.clear();
      rescan = false;
      page = [];
      scanning = false;
      retry = undefined;
    },
  };
}
