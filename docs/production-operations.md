# Production operations

This guide applies to the Phase 4 production deployment. It is deliberately
separate from `compose.dev.yml`: development's localhost ports, disposable
database, and dev-container SSH service are not a production topology.

Production uses `compose.prod.yml` with `api`, `web`, and `db` services.
`compose.external.yml` is the explicit external-database override: it places
the internal database behind an inactive profile and requires `DATABASE_URL`.
The default file deliberately clears an inherited `DATABASE_URL`; only the
override can point the API at an external database. Do not
substitute development commands into a NAS. The deployment provides:

- a multi-stage Node 24.13.1 API image and an nginx image that serves the
  static frontend, proxies `/api` to Fastify after stripping that prefix, and
  falls back to the SPA only for non-`/api` paths;
- an internal PostgreSQL 17 service with persistent storage by default;
- an explicitly selected external-database override or profile when
  `DATABASE_URL` is intentionally supplied, never an accidental connection to
  a host-local database;
- an optional read-only migration-source mount at `LEGACY_LIBRARY_ROOT`, persistent database storage,
  internal-only database networking, and application readiness checks;
- separate writable `pantry_import_data` and `pantry_managed_library` volumes
  for retained intake originals and published projects; never make the legacy
  library mount writable to enable imports;
- a mandatory BuildKit npm configuration secret sourced from the existing
  host npm configuration. The build must fail when that configured registry is
  unavailable, rather than retrying against a public registry.

Keep the deployment environment file and password-file secret outside Git with
owner-only permissions. Do not place registry credentials, database passwords,
NAS paths, model data, or private certificates in image layers, build
arguments, command history, or this repository. A custom npm CA, if needed,
must likewise be secret-mounted only for the dependency-install layer.

## Initial deployment

### Optional AI credentials

AI is optional; deterministic imports work without it. Set `AI_SETTINGS_KEY_FILE`
in the deployment environment to an existing host file containing exactly 32
random binary bytes. Restrict it to mode `0600` and make it readable by the API's
container UID 1000. For example, create it outside this repository using
`umask 077` and `openssl rand 32 > /private/path/pantry-ai.key`, then arrange its
ownership for that UID. Compose bind-mounts it read-only into the API. An absent
setting disables credential saves; a configured invalid/unreadable key fails
startup rather than silently losing access to saved credentials.

Provider credentials are AES-256-GCM encrypted in the site settings table with
provider IDs bound to the ciphertext. Back up this key separately from database
exports and include it in disaster-recovery procedures. Losing/changing it
requires re-entering provider credentials; database restore alone is insufficient.
Do not print it, commit it, or place it in an image. Development creates a private
key under ignored `.pantry-data/ai-settings.key` unless a key path is configured.

After deployment, operators open **Settings → AI**, add OpenAI API credentials or
a separately authorized GitHub token with Copilot access, refresh account models,
save a model selection, and choose one default provider. Copilot requires an
eligible account/subscription and organizational approval where applicable; it
does not reuse VS Code authentication. The SDK's platform runtime package must
be available for the deployment architecture. Live provider authentication,
model availability, and NAS runtime compatibility require an account-backed
acceptance test on the target deployment. Never put real credentials in test
fixtures. Image sharing is disabled by default and requires model capability
confirmation plus per-request user consent. See the import checkpoint for
data-sharing scope, limits, request recovery, and provider-retention caveats.

### Optional MCP access

Print Pantry exposes a stateless MCP Streamable HTTP endpoint at
`https://<private-origin>/api/mcp` only when `MCP_API_KEY_FILE` is set.
See [MCP setup and examples](mcp.md) for provisioning and rotation. If the
runtime uses a separate Compose file instead of `compose.prod.yml`, add
the read-only secret file mount and its container path to the **API
service only**. The private ingress must preserve `Host`, forward
`Authorization`, and allow origin-less POSTs to this exact endpoint.

Copy `deploy/production.env.example` into an ignored `.env`, fill its
placeholders, and restrict access to the file. The live library is managed
storage: set `MANAGED_LIBRARY_HOST_PATH` to an existing, application-writable
absolute host/NAS directory, or leave it blank to use the persistent managed
Docker volume. Set `LEGACY_LIBRARY_HOST_PATH` only when migrating an old library;
Compose mounts that optional source read-only at
`LEGACY_LIBRARY_ROOT=/mnt/legacy-library`. It is not served by the normal catalog.
`MANAGED_CLIENT_MOUNT_PREFIX`, when
set, is the separate client-visible path; do not expose a container-only path
to browser operators. For internal PostgreSQL, create an external password
file containing a unique 24+ character URI-safe password (for example,
`openssl rand -hex 24 > /private/path/db-password`), restrict it to its owner,
and set `DB_PASSWORD_FILE` to its absolute path. The tracked empty secret
placeholder cannot start the database.

Before building, confirm the library and secret paths exist and inspect the
Compose topology without printing its configuration (which can include
credentials). Export variables from the trusted, ignored `.env` for Bake;
Compose also reads that file from the repository root:

```sh
set -a
. ./.env
set +a
test -z "${LEGACY_LIBRARY_HOST_PATH:-}" || test -d "$LEGACY_LIBRARY_HOST_PATH"
test -z "${MANAGED_LIBRARY_HOST_PATH:-}" || test -d "$MANAGED_LIBRARY_HOST_PATH"
test -s "$HOST_NPM_CONFIG_FILE"
test -n "${DATABASE_URL:-}" || test -s "$DB_PASSWORD_FILE"
docker compose -p <composeproject> -f compose.prod.yml config --quiet
```

Use a dedicated database and database role if choosing the external
override, and verify the intended endpoint separately before migrations.
The migration command refuses databases containing unrelated schemas or
tables. An existing migration ledger must be a nonempty ordered prefix of
the packaged journal, matching every SQL hash and timestamp. The command
checks the exact head after upgrading. It never provisions an external
server, role, or database automatically.
Set exact private HTTPS `PUBLIC_ORIGIN` and `COOKIE_SECURE=true`. Docker
Compose v5 cannot grant
BuildKit filesystem access to the host npm configuration through `docker
compose build`; build the two images with Bake instead:

```sh
docker buildx bake -f compose.prod.yml \
  --allow=fs.read=/absolute/path/to/npmrc \
  --allow=fs.read=/absolute/path/to/secret-directory \
  --load \
  --set api.tags=<composeproject>-api:latest \
  --set web.tags=<composeproject>-web:latest \
  api web
```

The first allowed path is the `HOST_NPM_CONFIG_FILE` value. The secret directory covers the internal database password file and optional
npm CA/proxy secret files. Compose passes the npm configuration as the
required `npmrc` BuildKit
secret and can also secret-mount `npm_ca` and `npm_proxy`. The build must fail
if the configured registry cannot be reached; do not switch to a public
registry.

For a deliberately external database, set `DATABASE_URL` in the ignored
environment file, do not provide an internal database password file, and use
the external override consistently:

```sh
docker compose -p <composeproject> -f compose.prod.yml -f compose.external.yml \
  run --rm --no-deps api \
  node packages/db/dist/migrate.js
docker compose -p <composeproject> -f compose.prod.yml -f compose.external.yml \
  up -d --wait
```

This override starts only `web` and `api`; it never silently starts a local
database. Ensure the selected database is reachable before the migration step.

For the default internal database, wait for `db` to be healthy, apply
migrations, then start the application services:

```sh
docker compose -p <composeproject> -f compose.prod.yml up -d --wait db
docker compose -p <composeproject> -f compose.prod.yml run --rm --no-deps api \
  node packages/db/dist/migrate.js
docker compose -p <composeproject> -f compose.prod.yml up -d --wait api web
```

The frontend origin is intended for a private HTTPS reverse proxy, not direct
public internet exposure. At that boundary:

1. Terminate HTTPS at the private reverse proxy and preserve its original
   `Host` header (including any non-default port) and the browser's `Origin`
   header. The internal nginx-to-Fastify hop uses HTTP; Fastify does
   not trust forwarded headers to decide the public origin.
2. Use an origin allowed by the application; do not relax CORS merely to make a
   new proxy work.
3. Set `COOKIE_SECURE=true` behind HTTPS and make `PUBLIC_ORIGIN` exactly
   match the private HTTPS origin. Preserve the application's HttpOnly,
   SameSite session-cookie protections and its API CSRF/origin boundary; do
   not rewrite cookie attributes at the proxy.
4. Do not publish PostgreSQL. Restrict the application itself to the intended
   private network.

The Compose port defaults to host loopback for a reverse proxy on the Docker
host. A proxy in another network needs an explicitly scoped network/binding
and firewall policy; do not make the port publicly reachable simply to connect
it. These images are built for the builder's platform by default. Confirm the
NAS CPU architecture and build a matching image before transfer; the local
tests here do not establish NAS platform compatibility.

Local HTTP is only for intentionally isolated testing: set
`WEB_BIND_ADDRESS=127.0.0.1`, `PUBLIC_ORIGIN=http://127.0.0.1:<WEB_PORT>`,
`COOKIE_SECURE=false`, and `ALLOW_INSECURE_HTTP=true`. The application
refuses this exception when the host binding is non-loopback. Never use it
for a NAS or reverse-proxied deployment.

Migrations are not run by HTTP requests. After the API is running, create the
first household account interactively:

```sh
docker compose -p <composeproject> -f compose.prod.yml exec -it api \
  sh deploy/entrypoint.sh node apps/api/dist/provision.js operator operator
```

This command prompts for a password on a TTY and never accepts it as an
argument. The first account must be an operator. Replace the final role with
`requester` to create a request-only account: it can browse static previews
and submit and follow its own requests, but cannot select arbitrary source
files, view protected paths or geometry, or download source files. Image
previews for these accounts are resized to at most 640 pixels on the longest
side and stripped of embedded metadata. Add
`--trusted` after `requester` only for someone who needs source file access.
Requester accounts created before migration `0017_account_access` keep their
source access. Project notes are operator-only.

After bootstrap, use **Settings → Users** to approve or decline sign-ups and
create invitations. A sign-up is not an active account. Confirm the username
and request code directly with the person before approving it. A repeated
sign-up cannot replace the original password and receives a different code.
If the codes differ, use a private invitation with a fresh username instead.
Choose requester unless the
person needs original files or full operator control.

Share each setup link privately. Anyone who has it can claim the selected
access until it is used, revoked or expires after 24 hours. If a link is lost
or sent to the wrong person, revoke it and issue another. If the recipient
already claimed it, disable the account instead. Protect database backups:
restoring an older backup can restore pending approvals and previously used
or revoked invitations that have not yet expired. Review these before reopening
access. Keep the service behind private HTTPS.

Sign-up and setup each allow ten attempts per five minutes per connecting
address. Behind the bundled reverse proxy this is a shared household limit.
The API does not trust client-supplied forwarding headers.

Sessions expire after 14 days from sign-in, or 30 days for a request-only
account that explicitly chooses **Remember this personal device**. Trusted
file access and operator sessions always use 14 days. Automatic status checks
do not extend access. Approving accounts, issuing invitations, or saving or
deleting provider profiles requires a sign-in within the last 15 minutes.
After signing back in, review and resubmit the action. No write is replayed
automatically. Work held in an open tab is not a durable draft: save before
refreshing. If prompted earlier than expected, check the browser profile,
cookie retention, sign-out and administrator revocation before changing policy.

For account maintenance, use the same `exec -it api sh deploy/entrypoint.sh
node apps/api/dist/provision.js` prefix with these arguments:

| Arguments | Effect |
| --- | --- |
| `disable <username>` | Blocks sign-in and revokes every existing session. Cannot disable the last active operator. |
| `revoke-sessions <username>` | Signs the account out everywhere without changing its password or access. |
| `reset-password <username>` | Prompts for a replacement password and revokes all sessions; does not enable a disabled account. |
| `enable <username>` | Restores sign-in without restoring previously issued sessions. |

Recover a lost operator password from the deployment host using
`reset-password`. If the operator is disabled, reset the password before
running `enable`. For planned operator offboarding, verify a second operator
can sign in before disabling the first. This CLI is a host recovery tool:
restrict shell, container, and database access to trusted administrators.
Do not paste passwords into shell
history, Compose environment files, or automation. The entrypoint loads the
secret-derived `DATABASE_URL` for the exec process; it is required for the
internal password-file mode and is safe to use as the shared command for the
external-database mode. The migration `run` commands already invoke this
entrypoint automatically.

Finally, sign in through the private HTTPS origin and verify that the login
sets an `HttpOnly`, `Secure`, `SameSite=Strict` session cookie, a same-origin
mutation succeeds, and a mutation sent with another `Origin` is rejected.
Verify the origin is unreachable from outside the intended private network
and only the private reverse proxy can reach the web listener.

### Liveness, database readiness, and storage

- `GET /api/health` reports only whether the API process responds.
- `GET /api/ready` checks PostgreSQL and, in production, the exact release
  ledger and required schema columns. An older, newer or altered migration
  history returns 503. Investigate the mismatch; never edit the ledger to
  make the service appear healthy.
  Compose uses readiness, not NAS access, for container health.
- `GET /api/storage-health` requires an operator session. From the signed-in
  browser, open this URL to see separate `intake`, `managed`, and optional
  `legacy` results. A failed root returns HTTP 503 with no paths in the
  response; the API log identifies the failing root. The probe lists the
  directories and creates and removes a small temporary file in each writable
  root. It never writes to the legacy source or creates missing roots.

Storage health is a point-in-time check of the mounted directories, not a
test of mount identity, free capacity, backups, or tree completeness. On
the NAS, verify managed storage is the intended mounted share and writable by
UID 1000; a writable fallback directory may otherwise appear healthy. Do not
route public traffic to the deployment or use the storage endpoint as a
restart trigger. After mounting a legacy migration source, perform an operator
rescan. A healthy empty library is only authoritative when
`LEGACY_LIBRARY_ALLOW_EMPTY=true` is intentionally set. Otherwise an empty,
unavailable, or partial mount must not mark an existing catalog as missing.

## Routine operations and upgrades

### Preview cache

Run one API/worker per intake volume. No new mount or migration is required.
The service owns `IMPORT_STORAGE_ROOT/.preview-cache` (directory `0700`,
files `0600`). Keep it private: cached covers can include the original
embedded 3MF thumbnail. Restricted posters are separate, metadata-stripped
images up to 640 px. Standalone original photos and interactive geometry
are not written to this cache.

After upload publication, guided publication, or migration activation commits,
the worker prepares the chosen project cover for both access levels. It processes
one project at a time using the shared preview limit. Startup checks the
managed catalog in pages, including work missed during a restart. Additional
file previews are cached on demand. Missing or rolled-back catalog assets
cannot be served from the cache.

The disk cache holds up to 512 MiB or 10,000 entries, whichever comes first;
writes also reserve 256 MiB of free space. New imports and user requests may
evict older entries. Startup prioritizes the 512 most recently updated
projects even at capacity, then fills remaining space without evicting.
Transient background failures get up to three retries. Corrupt images are
regenerated on demand. An unavailable cache logs a warning and leaves
on-demand rendering available in memory. Check free space, ownership and
mounts before restarting. To rebuild, stop the API and move **only**
`.preview-cache` aside, then start the API. Never remove intake originals,
journals or the managed library. This directory alone may be omitted from
backups; it contains no authoritative project or recovery data.

### Model titles on an isolated network

If the API has only internal networks, set `MODEL_TITLE_WORKER=true` in its
runtime environment. Run **model-titles** from the release API image with
entrypoint `node` and command `apps/api/dist/model-title-worker.js` instead of
the database entrypoint. Attach only that worker to a dedicated outbound network
and a private internal network shared with the API. Publish no ports. Give it
no credentials, volumes or database network. Use a non-root user, read-only
filesystem, dropped capabilities and a memory limit. Check `GET /health`
on port 3001 inside the worker. Update the pinned worker image separately
when its code changes; the image-only updater replaces only API and web.

The API sends just the canonical model URL, without tracking, profile or
account information. The worker validates it again and uses the same restricted
HTTPS reader as direct mode. If a site requires a browser challenge or the
worker is unavailable, the form keeps the editable link or filename suggestion.
Leave the setting unset for direct lookups on networks that already allow them.

### Existing runtime-only NAS stack (image updates)

Use this path for an **existing** internal-PostgreSQL deployment with protected
`compose.json` and `ingress.json` in the same directory, a unique Compose project,
one healthy `db`, `api` and `web`, and revision-labelled app images. This is not
initial provisioning or a replacement for the build-enabled `compose.prod.yml`.
Keep the original UID, bind mounts, runtime secrets, private networks, ingress
and mounted nginx configuration there. Review changes to these requirements
separately: a mounted nginx file, for example, overrides the image's copy.

On the **build host**, use Bash, Git, Podman with linux/amd64 build support,
tar, gzip and `sha256sum` or `shasum`. From the repository root after tests:

```sh
export HOST_NPM_CONFIG_FILE=/absolute/path/to/approved/npmrc
# Also export HOST_NPM_CA_FILE and HOST_NPM_PROXY_ENV_FILE if required.
next=$(git rev-parse HEAD)
scripts/release.sh
bundle=".pantry-data/releases/$next"
```

The default refuses a dirty checkout. `scripts/release.sh "$next"` explicitly
builds just that commit even with unrelated edits. Both use `git archive`,
the two production Dockerfile targets and build-time secrets only. Before
export, the builder runs nginx's configuration check and loads the API as an
unprivileged alternate UID without networking. Cross-platform builders must
support running linux/amd64 images, not just exporting them. Each full
commit gets an immutable-by-convention release directory containing
`images.tar.gz` (Docker archive of API and web only), `images.json` and
`SHA256SUMS`. Keep the protected bundle for retries; do not rebuild over it.
Use only trusted local build output: checksums detect corruption, not provenance.
Do not send npm files, source, or credentials to the NAS.

Use an existing pinned SSH alias, noninteractive access, a POSIX login shell,
`sha256sum`, and Docker with Compose v2.29 on the NAS. Verify the intended
mounted storage and available space for the transfer, images and previous
images first. Substitute the actual values below (simple paths without spaces).

```sh
export PP_SSH=pantry-host PP_PROJECT=pantry PP_DIR=/absolute/path/to/stack
export PP_DOCKER=/absolute/path/to/docker   # omit if docker is on PATH
before=$(git rev-parse 'previous-release^{commit}')  # replace with recorded deployed ref
export PP_CURRENT="$before"
scripts/deploy.sh dry-run "$bundle"  # offline; no SSH
scripts/deploy.sh verify             # read-only check of the existing stack
```

The offline check compares the two commits' Drizzle tree, schema and migrator.
Changes to the migrator itself also stop the image-only path, even when no
SQL was added. Rehearse the reviewed migrator on an isolated restored copy.
**Schema changes require a separate reviewed migration and recovery plan**;
there is no skip flag. Never supply a fictitious current ref. For a migration,
quiesce writers, verify a coordinated recovery point, validate the target and
rehearse on a restored copy. Follow the migration procedure below with your
runtime Compose files and reviewed image override, not a NAS build. Retire
the previous rollback record when changing the schema. Image rollback cannot
undo database or filesystem changes.

During a maintenance window, quiesce imports, edits and share writers, take and
verify the coordinated backup described below, and record its ID. The gate is
an operator attestation, not a backup or restore check. Keep access restricted
until validation completes. Confirm the alias and project independently:

```sh
backup=verified-backup-identifier  # replace with this recovery point's actual ID
PP_CONFIRM=pantry-host:pantry PP_VERIFIED_BACKUP="$backup" \
  scripts/deploy.sh update "$bundle"
scripts/deploy.sh verify "$bundle"
```

The updater checks the project directory, health, running image IDs and OCI
revision labels (including the initial short-tag deployment), verifies the
transfer checksum, loads the images and validates their platform and revision.
It records one pre-update pair in `release.previous`, installs the image-only
`release.json` last in the Compose file order, and recreates only API and web
with no pulls, builds or dependency updates. It waits up to 180 seconds for
Compose health and checks that the database container stayed put. Allow brief
downtime. Never prune the previous images. For later manual operations include
`-p "$PP_PROJECT" -f compose.json -f ingress.json -f release.json` from the
stack directory; omitting the last file can revert the running version.

Verify `/api/ready` via private ingress, sign in, check `/api/storage-health`
and preview/download a known model. Record `next` as the deployed revision for
the next update. If startup fails **after** the override changed or smoke tests
fail, keep writers quiesced. After confirming data compatibility and the same
backup, run:

```sh
PP_CONFIRM=pantry-host:pantry PP_VERIFIED_BACKUP="$backup" \
  PP_CURRENT="$next" PP_PREVIOUS="$before" scripts/deploy.sh rollback
PP_CURRENT="$before" scripts/deploy.sh verify
```

Rollback checks both revisions, the active override, database identity and
saved image IDs; stopped or partially replaced app containers are supported.
If rollback itself fails after installing the previous override, repeat the
same rollback command with the original pair of revisions. It accepts only
the recorded old or attempted images for each service. A repeated completed
rollback verifies health without recreating the services.
It never restores data. If a gate fails, inspect the stack and backup record;
do not force the switch. An interrupted session may leave `.release-lock`:
only clear it after confirming no deployment is active and inspecting state.
If failure preceded activation, verify the original deployment instead.
Run `bash scripts/deploy.test.sh` locally for the fake-engine, fake-SSH rehearsal.

### Build-enabled Compose upgrades

Keep the production Compose revision, environment file, password-file secret,
library mount configuration, and database volume together as one deployment
record. Before an upgrade, record the currently running image/revision and
take a verified backup. Build the new image through the secret-based path,
stop `web` and `api` to quiesce application writes, run the explicit migration
with `run --rm --no-deps api node packages/db/dist/migrate.js`, then restart
with `up -d --wait api web`. Do not reset the database volume or replace a
failed migration with an empty database. When using an external database,
include `-f compose.external.yml` consistently in each Compose command.
Never point a migration or test command at an unrelated external schema.
If the dedicated-database guard rejects the target, correct the URL or
provision an empty application-only database; do not bypass it.

Legacy indexing is read-only and migration-only. Operators trigger it explicitly
from **Settings → Library → Advanced**, `library index`, or `/api/library/legacy-scan`; there
is no startup scan or scheduler. Managed catalog records come from publication
and adoption, not legacy scans. Configure ignored directories only
by directory name with `LEGACY_LIBRARY_IGNORED_DIRS`; do not use path fragments or
assume underscore-prefixed collections are disposable. Investigate a failed,
partial, or offline scan before retrying. Do not repair it by deleting catalog
rows or moving library files.

Production does not provide the development container's SSH service. Use the
NAS or container platform's separately approved administrative access path for
operations. Do not expose dev SSH ports, reuse development SSH keys, or claim
that live NAS, external-database, or reverse-proxy behavior was verified by
this repository.

### Managed review upgrade (0019)

This is a schema upgrade, not an image-only deployment. The migration adds
`library_reviews`, `projects.review_title` and `asset_versions.display_name`;
existing projects and versions start with null overrides. Back up and verify
the existing installation with its matching ledger first. Rehearse the new
migrator and review/apply/undo path on a separate clone of the restore, with
the copied files mounted read-only. Quiesce writers, recheck the backup
boundary and use the explicit migration command above. Keep the database
container and all storage mappings unchanged. Verify the 20-entry ledger,
current downloads, prior requests and operator-only review access. Retire
the previous image rollback record. The prior API refuses the new ledger;
on failure keep writes paused and recover the coordinated pre-upgrade database,
files and runtime configuration together, never just the old application image.

### Managed project edits upgrade (0020)

Use the explicit schema-upgrade procedure above, not an image-only update.
Migration 0020 adds `project_edits` without modifying existing files, IDs or
selections. Verify the 21-entry ledger, readiness, operator-only draft access,
and an earlier version-specific download on an isolated rehearsal copy. The
old API rejects this ledger; recover the coordinated pre-upgrade database
and storage together if needed.

The application exclusively owns both `project-edits/` trees. Back up
`IMPORT_STORAGE_ROOT/project-edits/<projectId>/<editId>/original` (including
discarded drafts) and `MANAGED_LIBRARY_ROOT/project-edits/<projectId>/<editId>/`
alongside the imported project trees. Do not share intake or grant external
writers access to either root. Stop writers before capturing the database
and both stores. Keep mount and project directory identities stable; replaced
mounts block outstanding draft publication. After a restore to different
storage, preserve the original backup and re-submit a verified private copy
as a new draft rather than changing the recorded mount identity.

After an interrupted upload, retry with the same upload key and bytes. After
an interrupted publication, refresh, review, and retry the same draft. A
synced file may precede the database commit; retry verifies and reuses it
without replacing conflicting data. Unregistered bytes are not catalog entries.
Investigate mismatches or abandoned files offline, never force a retry by
editing manifests or deleting an original. There is no automatic purge.
See [managed project edits](import-queue.md#managed-project-edits).

### Working folders upgrade (0021)

Apply the schema-upgrade procedure even when this feature is off. The
22-entry ledger adds `project_workspaces` for operator bindings, filesystem
identities, observations and check results. Existing projects start unbound.
Back up the database, working files and other stores together with writers
stopped. Roll back with the coordinated pre-upgrade backup, not just old images.

To opt in, add `-f compose.workspace.yml` after the production Compose
file(s) for configuration and startup. Set `PROJECT_WORKSPACE_HOST_PATH`
to an existing dedicated absolute directory and
`PROJECT_WORKSPACE_CLIENT_MOUNT_PREFIX` to its separate Mac mount (for
example `/Volumes/Pantry Work`). Operators can override that client path in
**Settings → Library** for their account in each browser. This does not mount
the share, move data or change the API's root. Check the host paths are distinct and
non-nested, including bind aliases. Do not expose legacy, managed or intake
storage to external writers. Only trusted operators should have access.
Map the share writer to the API process's effective UID and GID, which
runtime Compose may override. Keep directories at 0700 and files at 0600.
The Linux server needs `/proc`, stable device/inode identity, hard
links and directory sync. Do not mount subfolders inside this root.

Rehearse with synthetic files first. Confirm **Refresh changes** detects
an edit, explicit selection creates a private draft and a requester cannot see its path. Check errors in the
project editor. A changed mount or replaced project folder blocks intake;
restore the original mapping or disconnect, enable a fresh folder and move
verified working copies there manually. Never repoint database identities.
Disconnect before removing the override; removing it alone leaves the binding intact.
Interrupted copies may leave hidden temporary files or unregistered folders;
inspect them offline. The app never purges working folders. Reset starts a
new folder and retains the old one, so include disconnected folders in backups.

### Workspace snapshots upgrade (0024)

Use the schema-upgrade procedure, not an image-only update. Verify the 25-entry
ledger. The migration adds `project_snapshots`, a workspace review ID and
asset retirement timestamps. It does not move existing files or convert old
drafts. Existing flat folders stay flat until reset. Stop the old API before
upgrading so no background checks continue. Rehearse a partial checkout,
manual refresh, snapshot publication and a prior pinned download on an
isolated restore. Retain both `project-edits/` trees, the original managed
files and the database together: unchanged dependencies and earlier print
requests refer to earlier versions. Roll back only from a coordinated backup.

### Model color requests upgrade (0025)

Use the schema-upgrade procedure and a coordinated recovery point. Migration
0025 adds `print_request_files.colors` with an empty list for existing
requests. Verify the 26-entry ledger, replay an existing request and check a
multipart request on an isolated restore. No model files need conversion.
Do not roll back the images alone.

### Print detail upgrade (0026)

Use the coordinated schema-upgrade procedure, not an image-only update.
Restore the 26-entry database on an isolated cluster and rehearse 0026 twice.
Verify a 27-entry ledger, `print_requests.detail = 'operator'` on all existing
requests, and unchanged selections, colors, versions and queue history.
On the clone, submit a recolored request without source access and check an
operator's prepared download against the pinned originals. Review it in
Studio without slicing or dispatching. No printer connectivity is required.
Restore the coordinated pre-upgrade backup with its images for rollback.

### OpenSCAD customization upgrade (0027)

This requires the coordinated schema-upgrade procedure. Complete or cancel
outstanding legacy library migrations and adoptions before upgrading, including
verified copies awaiting activation. Adding `projects.scad` changes the project
inventory fingerprint, so regenerate any pending dry runs afterward. Rehearse migration
0027 on an isolated restore (ledger 27 to 28). Check that `projects.scad`
and `print_requests.customization` start null, that existing selections and
queue history are unchanged, and that a custom request still downloads its
exact STL after restart and after disabling the generator. Preserve the
managed `generated/` directory with all other library bytes. Generated
request assets are deliberately outside the active catalog. Do not prune
them based on retirement status. Roll back only with a coordinated backup.

Only enable reviewed designs. Each job runs in a separate Node 24 process
with a restricted filesystem, empty environment and an in-memory OpenSCAD
WebAssembly filesystem. No host library is mounted in the renderer. The
worker is not a separate OS network namespace; retain deployment egress and
container resource limits. One render runs at a time with up to three waiting.
The worker has a 20-second timeout, 128 MiB V8 old-space and 256 MiB WASM
linear memory limits, not a total process RSS guarantee. Maximums are 512 KiB
per entry script, 64 input files totaling 8 MiB and 250,000 output facets.
The process-local preview cache holds up to 64 entries and 64 MiB of STL
bytes for up to 30 minutes. Restarts and eviction require regeneration before
submission. Run a single API replica for this workflow.

### Printer model upgrade (0028)

Use the coordinated schema-upgrade procedure, not image-only replacement.
On an isolated restore, apply 0028 twice and verify the ledger advances
from 28 to 29 once. Existing printers matching the old X1C or X1 Carbon
name convention receive the `x1c` model; other printers receive `other`.
Check the saved models in Settings before export. Renames must not change
the model, printer ID, historical attempts or existing assignments.
Roll back with the coordinated backup and its matching images.

Generated STLs are synced before the queue lock. If commit status is
uncertain, retry with the original submission key before taking recovery
action. A crash can leave unregistered bytes; verify references against
the database and backup before any manual cleanup. Never delete a generated
file merely because its asset is retired.

## Backup and restore verification

The database and filesystem stores are separate recovery domains. Back up all:

| Domain | Include | Consistency requirement |
| --- | --- | --- |
| PostgreSQL | Catalog, accounts, sessions, requests, queue state, selected versions, and action history | Quiesce writes or use a PostgreSQL-consistent backup method. |
| Library | Model files, assets, sidecars, source metadata, and archive roots | Use storage-consistent snapshots/copies and retain the source-to-backup mapping. |
| Managed library | Entire `pantry_managed_library` volume, including project manifests, migration staging, and retained copies | Quiesce import publication and library migration, and capture with the matching database. |
| Import originals | Entire `pantry_import_data` volume, including batch receipts, recovery manifests, raw archives, and extracted input files | Retain even soft-removed inputs; capture with the matching database. |
| Deployment secrets/configuration | Environment values, password-file location, library/client mount mapping, and reverse-proxy configuration | Store separately with access controls; never commit secrets. |

Verify every backup non-destructively before relying on it:

Quiesce application and import/SMB writes while capturing a coordinated
database dump and snapshots/copies of every filesystem store. A PostgreSQL dump is internally
consistent, but it does not freeze a separately mounted library. Record both
capture times and reject a pair if file content changed between captures.
Preserve fractional file modification times: default tar formats can truncate
them to whole seconds, invalidating restored file identity checks. For each
store, use a filesystem snapshot preserving timestamps or a PAX-capable tar
(for example GNU tar on the backup host), with an unused archive path and a
new isolated restore directory on a filesystem with matching precision:

```sh
test ! -e "$archive" && test ! -L "$archive" &&
  tar --format=pax -czf "$archive" -C "$quiesced_store" . &&
  mkdir "$restore_copy" &&
  tar -xzpf "$archive" -C "$restore_copy"
```

Compare exact mtimes as well as paths, sizes and digests before accepting the
restore. Do not use `--touch` or rely on a seconds-only timestamp display.
Retain backups and their restore evidence according to an owner-approved
retention policy on storage independent of the live database/library; keep
at least one previously verified recovery point across upgrades. The
verification script retains its archive and fresh target; never reuse them
as a live database or silently remove them.

Run `scripts/verify-restore.sh` from a checkout of the release matching the
source database. The worker requires Bash 4+, Perl with `JSON::PP` and `Digest::SHA`, `sha256sum`
and PostgreSQL 17 client tools. It reads the latest journaled Drizzle snapshot
from `packages/db/drizzle/meta` for its expected public tables. Keep the
entire `packages/db/drizzle` tree alongside the checkout: the verifier checks
both ledgers against the journal and SQL files. A missing or unrecognized
table or a mismatched source ledger fails verification before the dump. Supply connection
settings through the environment, keeping credentials
in approved external authentication mechanisms rather than command history:

```sh
SOURCE_PGHOST=<source-host> \
SOURCE_PGPORT=<source-port> \
SOURCE_PGUSER=<source-user> \
SOURCE_PGDATABASE=<source-database> \
RESTORE_PGHOST=<isolated-host> \
RESTORE_PGPORT=<isolated-port> \
RESTORE_PGUSER=<isolated-user> \
RESTORE_PGDATABASE=<isolated-admin-database> \
RESTORE_DATABASE_NAME=print_pantry_restore_<unique> \
BACKUP_FILE=/absolute/path/to/backup \
scripts/verify-restore.sh
```

The script reads the source only, requires a fresh isolated restore
target, and checks the restored rowsets. It refuses an unsafe restore target;
do not bypass that refusal. Use a unique
`print_pantry_restore_<unique>` database name and never point `RESTORE_*` at
the production service. Independently verify the library backup by restoring
a **copy** outside the live mount and comparing a complete file manifest
(relative paths, sizes, and SHA-256 digests), including models, images,
sidecars, and archive roots. Keep this verification copy read-only to Print
Pantry; use the restored database only with that copy or a separate generated
fixture, never with the live library. Check representative catalog metadata,
selected versions, request/history/queue records, and authenticated
download/preview from the isolated restored pair. Record the backup identifier,
software revision, verification date, and result. Treat a failed verification
as an unusable backup.

To rehearse with generated data only, use a built checkout (`npm ci && npm run build`)
and run `bash scripts/verify-restore.test.sh`
(`CONTAINER_ENGINE=podman` is also supported). This CI check migrates an
isolated PostgreSQL 17 instance, exercises unsafe-target and unrelated-data
refusals, restores into a new database, and compares the catalog's restored
path, size and SHA-256 to a separately restored STL. It then logs in and
downloads that exact version through the application using the restored pair.
Each new migration must include its matching Drizzle snapshot: CI checks the
snapshot inventory against the database created by the actual migrator.
The temporary PostgreSQL port is published on loopback only. Its container and
archive volume are disposable; this rehearsal does not back up a real site.

Manual intake uses `IMPORT_STORAGE_ROOT=/var/lib/print-pantry/imports` and
`MANAGED_LIBRARY_ROOT=/var/lib/print-pantry/managed` in production Compose.
Custom mounts must keep those roots separate from each other and from the
legacy root, writable only by the application account, and free of symlink
components. Do not run external writers against managed projects. Configure
`MANAGED_CLIENT_MOUNT_PREFIX` only when clients have a separate usable mount.
The included nginx permits 256 MiB upload bodies and 300-second upstream
timeouts; an outer proxy must also permit the intended upload size/time.

Intake operations are synchronous requests with durable recovery states.
After an interrupted publish, open the import and retry publication;
`publishing` or `catalog_pending` reuses its reserved project identity,
verifies the existing manifest and complete file inventory, and registers the
catalog without overwriting an unrelated destination. Investigate storage or
hash errors rather than modifying manifests to force a retry. A retry that
finds new duplicates requires explicit acknowledgement. There is no periodic
managed-root reconciler yet: do not edit or remove managed files externally.
Never manually delete originals or stage folders while an operation is active.
Retained originals have no automatic purge; agree a retention policy and
independent backup before any future cleanup feature is enabled. See
[the manual-import guide](import-queue.md) for limits and operator testing.

Per-project library adoption uses separately approved copy/verify/activate
requests with durable database journals. Bulk initialization uses the same
services through a persistent API-side runner and requires separate batch copy
and activation approvals. The CLI authenticates against that API; it does not
run an independent filesystem migration. Keep `LEGACY_LIBRARY_ROOT` read-only and retain
its original files: neither activation nor restoration requires source write
access. Scans and publication share an exclusive database lock with migration.
Only activation exposes a legacy project in the live catalog. Restoration
hides it again and marks retained print-request files `migration_required`;
there is no fallback to legacy downloads. Legacy storage can be omitted from
a managed-only installation, but must be restored at the approved identity
before resuming or restoring old migrations.
After a timeout/restart, reopen the saved plan and refresh progress before
retrying; an operation may have completed after the browser stopped waiting.
The roots and their filesystem identities must match the approved mounts.
Do not delete private `.migration-*` staging or `.retained-*` copies, or move
restored managed directories, without reviewing the journal and backup coverage.
There is no purge or periodic drift reconciler. Verify real-library backups
before adoption and exercise the
[synthetic adoption/restore checkpoint](import-queue.md#library-adoption-copy-verify-activate-and-restore)
first. See the [bulk workflow and CLI guide](import-queue.md#bulk-library-initialization-and-cli)
for run recovery, partial-result exit codes, password handling, and storage
configuration. Legacy scans are deferred during active/reviewable bulk runs;
cancel abandoned runs rather than leaving them awaiting approval indefinitely.

For an interrupted legacy import prepare or publication, keep the journal,
originals, intake copies, and managed destination together. Free space or
quota on the approved volume if it is full. For a disconnected or read-only
volume, stop the writers and fix the mount or service permissions before
retrying; legacy storage should remain read-only. Check the mounts from
inside the service environment before restarting. Refresh progress, then
retry the failed step from its latest revision. Do not remove a partial
destination or edit its `project.json` to make the retry succeed.

If a mount was replaced, the saved journal must not resume on the replacement,
even at the same path and with identical bytes. To resume, reconnect the
original storage at the approved identity. If it is lost, preserve the
journal and backups for incident review; do not edit the recorded root
identities or try to republish in the production catalog as a workaround.
Rehearse with the matching database backup and independently restored managed
tree on an isolated instance. Preserve relative paths, file modification
times, and `project.json` manifests. Keep the tree read-only for verification
and leave the workers stopped; compare paths, sizes and SHA-256 digests with
the trusted backup inventory or restored catalog, **not** solely with the
manifest on the replacement. For an optional end-to-end download check,
start the API only against a disposable restored database with no pending
worker jobs and read-only library mounts. Managed downloads verify the
catalog's size, modification time and SHA-256 before serving bytes. This
check is not a journal rebind, full-tree verification, or approval to resume
production writes. If the restored catalog or bytes disagree, keep the
replacement isolated and investigate which backup set is complete.

Refuse a restore target unless it is positively identified as the disposable
verification instance. Do not automate broad deletes, volume removal, or a
restore that cannot demonstrate that isolation.

## Troubleshooting

| Symptom | Safe response |
| --- | --- |
| Image build cannot download packages | Verify the required host npm configuration secret and optional CA secret are mounted for the build. Do not change to a public registry. |
| API is not ready | Check the application and database logs, connectivity, migration result, and required `DATABASE_URL`; do not reset a production volume. |
| Login fails only behind HTTPS | Verify the proxy forwards the correct scheme/host and that `COOKIE_SECURE=true` is set only for HTTPS. Do not weaken cookie or origin protections. |
| Library appears empty or files become unavailable | Verify the read-only mount and scan status first. Keep `LEGACY_LIBRARY_ALLOW_EMPTY=false` unless an intentionally empty healthy library is being cataloged. |
| Client copy-path is unusable | Correct `MANAGED_CLIENT_MOUNT_PREFIX` to the operator's mounted path; it must not be a container path. |
| Upgrade fails during migration | Keep the old deployment stopped or isolated as appropriate, restore only to a verified target if needed, and investigate the migration error before retrying. |

## Retiring the generated catalog

The old generated HTML/SQLite catalog remains owned by the separate
`automation-scripts` repository. This repository does **not** change that
repository or move/delete real files. Coordinate its handoff as a separate,
reviewed change covering:

1. Inventory current generation and import behavior in
   `organization/3d-print-catalog-functions.sh`,
   `organization/manage-3d-print-catalog.sh`, and
   `organization/organize-3d-imports.sh`.
2. Preserve import organization, safe renaming rules, and source metadata in
   the replacement workflow. Configure the archive root explicitly; never
   infer a personal NAS path.
3. Replace generated-catalog duplicate checks with a reviewed equivalent.
   Compare duplicate decisions on representative synthetic/import fixtures
   before changing behavior.
4. Copy the real library and independently verify backup coverage before any
   generated-catalog retirement. Verify imports, project discovery, source
   metadata, archive-root behavior, and duplicate handling against the copy.
5. Cut over only after the new catalog is usable and recovery has been
   rehearsed. Archive or remove generated HTML/SQLite only under the external
   repository's approved plan; do not keep two authoritative catalogs.

No real library, NAS, or automation-scripts behavior is verified by this
guide. Record that verification with the owner when the separate handoff is
performed.
