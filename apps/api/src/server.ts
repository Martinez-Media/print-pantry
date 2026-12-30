import type { HealthResponse, ReadinessResponse } from '@print-pantry/contracts';
import { assertMigrationHead } from '@print-pantry/db';
import Fastify from 'fastify';
import type { Pool } from 'pg';
import { createAuth } from './auth.js';
import { registerAccounts } from './accounts.js';
import { registerCatalog, type CatalogOptions } from './catalog.js';
import { registerRequests } from './requests.js';
import { registerPreparation } from './print-preparation.js';
import { registerPrinterStatus } from './printer-status.js';
import { registerImports } from './imports.js';
import { registerImportIntake } from './import-intake.js';
import { registerSourceDiscovery } from './source-discovery.js';
import { registerLibraryManagement } from './library-management.js';
import { libraryMigrationForPlan, registerLibraryMigrations } from './library-migrations.js';
import { registerLibraryAdoption } from './library-adoption.js';
import { registerLegacyImports } from './library-import.js';
import { createAiSettingsService, registerAiSettings, type AiSettingsOptions } from './ai-settings.js';
import { listAiModels } from './ai-providers.js';
import { createStorageHealth } from './storage-health.js';
import { registerLibraryReview } from './library-review.js';
import { registerProjectEdits } from './project-edits.js';
import { registerWorkspaces } from './project-workspaces.js';
import type { WorkspaceOptions } from './workspace-storage.js';
import { registerMcp, type McpKey } from './mcp.js';

export function buildServer(
  pool: Pick<Pool, 'query'>,
  catalog?: CatalogOptions & WorkspaceOptions & { secureCookie: boolean; ai?: Partial<AiSettingsOptions>; bambuConfigFile?: string; mcpKey?: McpKey },
  publicOrigin?: string,
  server = Fastify({ logger: true }),
) {
  if (publicOrigin) {
    const host = new URL(publicOrigin).host;
    server.addHook('onRequest', async (request, reply) => {
      if (request.method === 'GET' || request.method === 'HEAD' || request.method === 'OPTIONS') return;
      if (catalog?.mcpKey && request.routeOptions.url === '/mcp') return;
      if (request.headers.origin !== publicOrigin || request.headers.host !== host) {
        return reply.code(403).send({ error: 'Request origin or host is not allowed' });
      }
    });
  }

  server.get<{ Reply: HealthResponse }>('/health', async () => ({ status: 'ok' }));
  server.get<{ Reply: ReadinessResponse }>('/ready', async (_request, reply) => {
    try {
      if (publicOrigin) {
        await assertMigrationHead(pool);
        await pool.query(`SELECT users.session_epoch, users.disabled_at, users.can_access_source_files, projects.english_title, projects.review_title, projects.scad, print_requests.detail, print_requests.customization
          FROM users, print_requests, request_queue_state, projects LIMIT 0`);
        await pool.query('SELECT asset_versions.display_name, library_reviews.revision, print_request_files.colors FROM asset_versions, library_reviews, print_request_files LIMIT 0');
        await pool.query('SELECT project_edits.published_at, project_workspaces.review_id, project_snapshots.published_at, assets.retired_at FROM project_edits, project_workspaces, project_snapshots, assets LIMIT 0');
        await pool.query('SELECT model FROM printers LIMIT 0');
      } else {
        await pool.query('SELECT 1');
      }
      return { status: 'ready' };
    } catch (error) {
      server.log.error({ err: error }, 'Database readiness check failed');
      return reply.code(503).send({ status: 'unavailable' });
    }
  });

  if (catalog) {
    const auth = createAuth(server, catalog.pool, catalog.secureCookie);
    if (catalog.mcpKey) registerMcp(server, catalog.pool, auth, catalog.mcpKey, publicOrigin);
    registerAccounts(server, catalog.pool, auth);
    if (catalog.importStorage) {
      const checkStorage = createStorageHealth(catalog.importStorage, catalog.root);
      server.get('/storage-health', { preHandler: auth.operatorOnly }, async (_request, reply) => {
        const checks = await checkStorage();
        for (const [storage, result] of Object.entries(checks)) {
          if (result.status === 'unavailable') server.log.warn({ err: result.error, storage }, 'Storage probe failed');
        }
        const roots = { intake: checks.intake.status, managed: checks.managed.status, legacy: checks.legacy.status };
        const available = Object.values(roots).every((status) => status !== 'unavailable');
        return reply.code(available ? 200 : 503).send({ status: available ? 'ready' : 'unavailable', roots });
      });
    }
    const ai = createAiSettingsService(catalog.pool, { listModels: listAiModels, ...catalog.ai });
    registerAiSettings(server, ai, auth);
    registerLibraryReview(server, catalog.pool, auth, catalog.managedRoot, ai);
    const modelPalette = registerCatalog(server, catalog, auth, catalog.importStorage?.intakeRoot);
    registerRequests(server, catalog.pool, auth, modelPalette, catalog.managedRoot);
    const observe = registerPrinterStatus(server, catalog.pool, auth, catalog.bambuConfigFile);
    registerPreparation(server, catalog.pool, auth, catalog.managedRoot, modelPalette, observe);
    registerImports(server, catalog.pool, auth);
    server.addContentTypeParser('application/octet-stream', (_request, stream, done) => done(null, stream));
    registerImportIntake(server, catalog.pool, auth, catalog.root, catalog.importStorage, catalog.previews);
    registerProjectEdits(server, catalog.pool, auth, catalog);
    registerWorkspaces(server, catalog.pool, auth, catalog);
    registerSourceDiscovery(server, catalog.pool, auth, catalog);
    registerLibraryManagement(server, catalog.pool, auth, catalog, (id) => libraryMigrationForPlan(catalog.pool, id));
    registerLibraryMigrations(server, catalog.pool, auth, catalog);
    registerLibraryAdoption(server, catalog.pool, auth, catalog);
    registerLegacyImports(server, catalog.pool, auth, { root: catalog.root, importStorage: catalog.importStorage,
      ai, read3mfGeometry: catalog.read3mfGeometry,
      ignoredDirectories: (process.env.LEGACY_LIBRARY_IGNORED_DIRS ?? '').split(',').map((name) => name.trim()).filter(Boolean) });
  }

  return server;
}
