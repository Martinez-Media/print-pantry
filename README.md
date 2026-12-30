# Print Pantry

A cozy home for 3D print files: browse a model library, pick a project, and
queue a print request.

The React/Vite catalog, Fastify API, typed shared contracts, and PostgreSQL
catalog and request queue use Drizzle migrations. Files remain usable outside
the app; no print is automatically started.

See [KICKOFF.md](KICKOFF.md) for the initial product and implementation brief.
For production deployment, routine operations, backup/restore verification, and
the generated-catalog retirement handoff, see
[docs/production-operations.md](docs/production-operations.md) for the
production Compose commands, prerequisites, and safeguards.

## Workspace and commands

Use **Node 24.13.1** (see `.node-version`) and the npm registry already
configured for your environment. Do not change the registry to work around an
installation failure. The project `.npmrc` omits registry-specific tarball
URLs from the lockfile so each environment uses its own configured registry
without changing pinned versions or integrity checks. `npm ci` installs the checked-in lockfile. The workspace
contains `apps/web`, `apps/api`, `packages/contracts`, `packages/db`,
and `packages/indexer`.

| Command | Purpose |
| --- | --- |
| `npm run dev` | Build shared packages, migrate the database, then watch shared outputs and the API/web |
| `npm run build` | Build shared packages, API, then web |
| `npm run typecheck` | Build shared declarations first, then type-check all workspaces |
| `npm run lint` | Lint workspace code |
| `npm test` | Run focused API, React, and database tests (requires isolated test DB) |
| `npm run test:browser` | Run synthetic localhost desktop/mobile Edge/Chromium request journeys (see below) |
| `npm run db:generate` | Generate a reviewed SQL migration from schema changes |
| `npm run db:migrate` | Apply versioned migrations to `DATABASE_URL` (build first) |
| `npm run library -- --help` | Shared-backend bulk library adoption utility (build first; API must be running) |

Migrations live in `packages/db/drizzle/`, including Drizzle's version journal.
Commit generated SQL, the journal and the matching schema snapshot together.
The database tests check their order and snapshot history. Inspect SQL before
applying it. The API does **not** migrate on request. `npm run dev` applies pending migrations
before starting the API and web processes; CI exercises migrations against
`print_pantry_test`. For host-only
development, provide your own isolated PostgreSQL, set `DATABASE_URL`,
`TEST_DATABASE_URL` (the latter must point to `print_pantry_test`), and
optionally `LEGACY_LIBRARY_ROOT` to an **unrelated synthetic/test migration directory**, then run
`npm run build && npm test && npm run dev`. Never target
an external or production database with the test URL.

The shared packages export compiled `dist` files. Root `typecheck` deliberately
builds them first so it works immediately after `npm ci`; root `dev` does the
same before starting five coordinated watchers. Changes in contracts, DB, or indexer
source rebuild their outputs, and the API watcher restarts when shared outputs
change. Stop all watchers together with Ctrl+C; a failed initial shared build
prevents startup rather than serving stale output.

`GET /health` reports process liveness; `GET /ready` checks PostgreSQL
connectivity and returns HTTP 503 when it is unavailable. The frontend calls
`/api/*` through the Vite development proxy; it removes the `/api` prefix
before forwarding to Fastify.

## Library catalog and household access

Set `DISPLAY_LANGUAGE=en` (default) or `DISPLAY_LANGUAGE=original` in the
development or production Compose environment and recreate the API container.
English mode uses the operator-reviewed English title when present, otherwise
the original project name. Both names remain searchable in either mode.
Operators can set or clear the English title in project metadata or import
review. An explicitly requested AI organization review can suggest a title;
display language never triggers a provider call, renames files, changes the host
locale, or rewrites existing print requests.

Operators can open **Settings > Library > Advanced > Bulk import** (`/import-library`) to
select project roots from a searchable folder tree, review editable categories
and file paths, and prepare verified recovery and organized intake copies.
Selections and edits persist across reloads; no prior catalog scan is required.
Optional **AI organization** adds a separately reviewed proposal before staging.
Operators configure OpenAI or GitHub Copilot SDK profiles, account models, and a
site default at **Settings > AI** (`/settings/ai`). Credentials remain encrypted
server-side; inventory sharing requires consent, and render sharing is off by
default. Deterministic imports require no provider. After staging, operators
can explicitly publish verified copies to the managed catalog, reconcile them,
or restore the original catalog locations without deleting either copy.
See the [guided import workflow](docs/import-queue.md#guided-legacy-library-import)
for recovery paths, limits, and shared agent APIs.

Projects open on **Overview**. Choose **Request** to configure a print, or
**Use this part** to carry a previewed model into the request. Operators use
**Manage** to edit project details, review source links and configure print
options. Saved options show their files, counts and recommended status.
**Add source** previews a URL for approval without changing the display URL.
Switching tabs keeps drafts on the page. **Back to results** returns to a filtered library.

Gallery covers skip standalone photos over 8 MiB and try up to four
eligible candidates when a preview cannot be decoded. The original files
remain downloadable with source access. Storage errors still surface.
To check search query work after building and migrating an isolated
`print_pantry_test` database, set `TEST_DATABASE_URL` and run
`node scripts/catalog-search-probe.mjs`. The probe uses temporary tables,
checks the page and inventory share a single match pass, and prints PostgreSQL
execution times for 1,000 synthetic projects and 5,000 assets.

On a managed project, operators can choose [**Workspace → Add or manage files**](docs/import-queue.md#managed-project-edits)
to review private STL or 3MF drafts and publish separate file
variants without re-indexing or changing earlier print selections. Keep
external editors off both application-owned storage roots. Import rollback
and migration restore are blocked while a project has drafts, published edits,
a connected working folder or a retained customized print (even if canceled).

With [working folders](docs/import-queue.md#bambu-studio-working-folders)
configured, use **Workspace** to copy the project tree or just the files you
need. The generated root `project.json` stays in managed storage; nested
files with that name remain editable. Set your local mount in **Settings → Library**. Nothing watches the
folder. Choose **Refresh changes**, select additions, edits and removals,
then **Save selected as draft**. Publishing a snapshot preserves relative
paths, including scripts and README files. Existing requests keep their pinned
versions. Manual STL and 3MF uploads still work without a mounted share.

### Customizing an OpenSCAD design

1. Add a `.scad` file to a managed project. For a multi-file design, import
   the project together so its relative paths are preserved. In **Manage →
   Customizable designs**, an operator enables a trusted entry file, gives it
   a friendly name and picks the editable fields. Add units and short hints
   where useful. Named presets can include one recommended starting point.
   Saving one design preserves other unsaved drafts on the page. If the
   source inventory or the same rule changed, review your draft before
   discarding it and reloading. Design input changes require fresh approval.
2. On **Overview**, choose **Customize** or select the customizable design
   in **Request**. Pick a preset or use the recommended one, personalize any
   text and optionally open **Adjust dimensions and options**. Without a
   recommendation the design starts with its original values. Sliders follow
   the design's step or use tenths (hundredths for ranges under one unit);
   typing a valid value preserves its precision. Choose **Generate preview**.
   Check dimensions and the model in different views. After a change choose
   **Update preview**; the previous shape cannot be submitted with new values.
   Preset values are inputs, not the finished size. The preview shows the
   approximate overall width, depth and height in millimetres.
3. Choose color, quantity and detail, then submit normally. The operator
   receives the chosen parameters and exact generated STL in the queue.
   It is separate from the shared project. The operator can download that
   version or use **Prepare print** for a supported printer.

The customizer reads simple top-level strings, booleans, numbers, numeric ranges
and labelled choices in OpenSCAD Customizer comments. Expressions, vectors,
hidden fields and declarations after the first module or block are not editable.
It renders a single-color STL, not a painted project. The renderer includes
Roboto Regular; other fonts and external libraries may need adjustments.
Include project-local `.scad` dependencies and use literal relative paths for
imported STL, SVG, DXF or DAT files. Request-only users see projected images
and dimensions, not the source or downloadable geometry.

**Settings → Library → Advanced → Selected projects** retains paginated legacy/managed inventory and
saved reorganization dry runs. Previews preserve existing project IDs and
internal file layout, flag filesystem/storage blockers, and do not move or
activate files. A separately approved migration copies and freshly verifies each
project before explicit activation, preserving IDs and retaining legacy originals.
Jobs support retry, cancellation of unactivated work, and verified restoration.
For initial setup or large libraries, **Initialize or adopt an existing library**
plans all indexed legacy projects and runs copy/verification and activation under
two batch-level approvals. The CLI uses that same persistent backend, not a
separate filesystem-moving script. See the
[bulk initialization and CLI guide](docs/import-queue.md#bulk-library-initialization-and-cli).
See the [library adoption testing checkpoint](docs/import-queue.md#library-adoption-copy-verify-activate-and-restore)
before proceeding with library adoption.

The live catalog, downloads, previews, and new print requests use **managed
storage only**. `MANAGED_LIBRARY_ROOT` is the API's writable live-library path.
In Compose, set `MANAGED_LIBRARY_HOST_PATH` to an existing, application-writable
host/NAS directory to bind-mount it. When blank, development uses the ignored
workspace `.pantry-data/library`; production uses `pantry_managed_library`.
`MANAGED_CLIENT_MOUNT_PREFIX` is a separate,
absolute POSIX path visible to the browser operator, for example a locally
mounted share. It is optional: without it, the UI shows relative paths but
does not claim to know a usable local path. Never put an internal container
path in this setting unless clients can actually access it. Copy-path uses
the browser clipboard and shows the path for manual copying if permission
is denied. Downloads are authenticated; local `file://` opening is not assumed.

An old library is optional and used **only for migration**. Set
`LEGACY_LIBRARY_HOST_PATH` in Compose to mount it read-only at
`LEGACY_LIBRARY_ROOT=/mnt/legacy-library`. Outside Compose, set
`LEGACY_LIBRARY_ROOT` directly. Leave these unset for a fresh managed-only
installation. Legacy projects remain in **Settings > Library > Advanced**, but are hidden
from normal browsing and cannot serve files or new print requests until
activation. Restoration hides them again; historical requests are retained
with `migration_required` file availability.

Set `LEGACY_LIBRARY_IGNORED_DIRS` to comma-separated directory **names** to skip
for your library (for example `recovery,temp,private`). Only explicitly
configured names are ignored; underscore-prefixed collections remain eligible.
There is no startup or scheduled legacy scan. In **Settings > Library > Advanced**, choose
**Index legacy library for migration**, or use `npm run library -- index`
with operator credentials. Operator-only `POST /api/library/legacy-scan` starts indexing;
`GET /api/library/legacy-scan` exposes scan failures and timestamps. Failed,
partial, or offline scans do not mark every file missing. The database retains
stable IDs, historical versions, and user-authored metadata when files change.
An unexpectedly empty previously populated mount is treated as non-authoritative,
including when placeholder directories remain. Set `LEGACY_LIBRARY_ALLOW_EMPTY=true`
**only** if the mount is known healthy and you intentionally want a completely
empty library to mark prior entries missing; the default is safer for a NAS.
Boundary overrides and metadata edits require the operator role; changing a
boundary takes effect on the next rescan. Scanning never moves, renames, or
deletes library files. Do not test against a real NAS library.

Configuration change: rename `LIBRARY_HOST_PATH` / `LIBRARY_ROOT` to their
`LEGACY_` equivalents and recreate the containers (rebuild/reopen the dev
container). Old `LIBRARY_ROOT` is rejected, not treated as live storage.
`SCAN_INTERVAL_MINUTES` and the legacy `CLIENT_MOUNT_PREFIX` are no longer
used. Cancel active migration plans before changing roots, then make fresh
plans; retained historical previews are not new approvals.

In the local Compose environment, `npm run dev` creates an initial operator
account only when the `print_pantry_dev` database has no users. Sign in with
`admin` / `print-pantry-dev`; change this password for any shared environment.
The seed is enabled only in `compose.dev.yml` and refuses non-local databases.

For other environments, run migrations first, then provision the first account
**interactively** from inside the running container:

```sh
docker compose -f compose.dev.yml exec app npm run account:create -w @print-pantry/api -- operator operator
```

The first account must be an operator; create requesters with the same command
and `requester` as the second argument. A password prompt requires an
interactive terminal and does not echo or accept passwords as command-line
arguments. There is no default account outside local development.

Anyone who can reach the sign-in page can request an account. They cannot
sign in until an operator approves the request in **Settings → Users**.
Operators can also create a one-time setup link and send it privately.
The recipient chooses their password within 24 hours. No email service is needed.

Choose **Requester** for ordinary requests. Trusted access also allows access
to original files. Operators manage the library, queue, settings and accounts.
Ask the person for their request code and compare it with the pending request
before granting access. If the codes differ, do not approve it.

Sessions use HttpOnly SameSite cookies and expire 14 days after sign-in.
Request-only users can opt into **Remember this personal device** for 30 days.
This does not extend operator or trusted-file sessions. Background polling never
renews access. After a session ends, resume as the same person in the same tab,
review the form and retry the action yourself. A newer version notice means
save your work before refreshing. Set `COOKIE_SECURE=true`
when deploying behind private HTTPS (the development container uses HTTP).
Do not publish the app directly to the internet.

Authenticated `GET /api/catalog/projects` accepts `q`, `category`,
`fileType`, `page`, and `pageSize` (at most 50).
`GET /api/catalog/projects/:id` returns associated files, source metadata, and
stable asset/version IDs. File downloads use
`GET /api/catalog/assets/:id/download`; requesting an unavailable historical
version returns 410 rather than silently substituting a different file.
Operator metadata edits use `PATCH /api/catalog/projects/:id`; explicit
project-boundary overrides use `PUT /api/library/legacy-boundaries`. Authentication
uses `/api/auth/login`, `/api/auth/me`, and `/api/auth/logout`. Frontend and
external clients must forward the session cookie. Generated mesh thumbnails,
validated images, embedded 3MF thumbnails, and interactive STL/3MF geometry are
served only through authenticated routes with bounded processing. For 3MF
thumbnails, the primary thumbnail takes precedence, then the lowest numbered
Bambu/Orca plate (full image before no-light and small variants; PNG before
JPEG within a variant). If no thumbnail is embedded, a depth-tested WebP
is rendered from the complete build (up to 350,000 faces). STL renders use
all faces up to 250,000. Excessive overdraw is rejected, not replaced by
a perforated model. Restricted accounts receive static images no larger
than 640 px without source metadata and cannot access geometry.
The API caches previews and geometry in memory (64 MiB, 512 entries).
Static posters also survive restarts in the private intake volume. A single
background worker prepares project covers after publication or activation
and fills missing covers on startup, without delaying an import. Each request
still checks permissions, version and file identity. See the
[cache limits and recovery procedure](docs/production-operations.md#preview-cache).

**View in 3D** loads on demand for accounts with source access. Select a
part or painted filament under **Model colors** to preview an available
swatch or a custom color. **Reset colors** clears this model's overrides.
Choose **Use this part** or select the same version in **Request** to send
the overrides. Custom colors are special requests, not inventory. No change
is written to the model, slicer settings, printer or embedded preview.

The viewer uses saved Bambu/Orca filament assignments, including subdivided
`paint_color` faces, and simple 3MF base materials and color groups. Uncolored
parts and named ASCII STL solids use contrasting preview colors. Ordinary
binary STL files have one color per file. Textures, gradients and physical
filament appearance are not simulated. **Bottom** shows face-down lettering.

The geometry endpoint returns JSON by default. Existing binary clients use
`application/vnd.print-pantry.mesh` (nine little-endian float64 values per
triangle, `X-Mesh-Sampled: 0` or `1`). The viewer requests
`application/vnd.print-pantry.mesh-colors`: a little-endian uint32 metadata
length, UTF-8 JSON `{palette, approximate?}`, one zero-based slot byte per
face, then the same coordinates. All formats support gzip.
Dimensions are native model units, not guaranteed millimeters.
3MF geometry streams up to 32 MiB of model XML and 750,000 combined vertex
and triangle records, with separate bounds on XML and component expansion.
Interactive geometry is complete up to 250,000 original faces. Paint
subdivision can expand that to 350,000 faces; excess or malformed paint
falls back to an approximate preview with a warning. Larger supported
3MF builds return a flagged 75,000-face sample. Unsupported geometry leaves any valid
static preview and source downloads available according to permissions. The app
can suggest public model page titles but never downloads model files automatically.

The operator UI can mark a project folder as an explicit boundary. For a deeper
collection that the default grouping misclassifies, the same operator-only
boundary endpoint also accepts `{"relativePath":"Category/Collection","kind":"collection"}`
or `"kind":"project"`; `DELETE /api/library/legacy-boundaries` with the same
`relativePath` removes an override. These are library-relative directory
paths, not absolute host paths. Rescan after changing a boundary.

For backups, stop writes and back up the PostgreSQL database **as well as**
the legacy library, managed library, and retained import originals. Verify the database backup by restoring
into a separate disposable PostgreSQL instance, applying migrations there,
and checking project/asset/version counts and representative metadata without
pointing the restored instance at the real library. Never use a restore test
against an existing database or let it scan the real NAS. Include request,
selected-file, queue, and action-history records in restore verification.

## New-print submissions and import queue

Requesters choose **Request from a link**, check a source URL,
and submit an optional title and notes to **Model links**. Operators can open the
source website, accept the submission into **Awaiting files**, or decline/cancel
it with a reason. Matching active imports are shared without exposing another
requester's private submission notes. This queue is separate from the existing
file-backed print queue.

Operators can choose **Add to library**, select files or ZIPs with or without a
model link and choose **Review files**. For a household link, choose **Accept
and add files** instead. Check the suggested title and layout before
publishing, or save just the link for later. Print Pantry tries to read the title
from supported public model pages. If that fails, it uses the link or filename.
Original uploads are retained separately; publishing does not write
to or reorganize the legacy library. Development defaults to ignored
`.pantry-data/intake` and `.pantry-data/library`; production uses separate
persistent volumes. No AI key is required. See
[the testing checkpoint and API guide](docs/import-queue.md) for the exact scope,
known-site matching, privacy rules, and hands-on checks, and
[the phased plan](docs/import-plan.md) for subsequent library-management work.
Project IDs are now database-generated bigint values represented as decimal
strings in APIs. Versioned migrations preserve catalog records and existing
print-request references; existing folders are not renamed.

Operators can also open **Manage sources** on a project, discover URLs from its
existing catalog value and indexed shortcuts/metadata, and approve selected
source associations for duplicate detection. Discovery is offline and read-only
for files. It does not change the project's display source URL or other metadata.
See [source recovery](docs/import-queue.md#existing-project-source-recovery) for
the approval workflow and limits.

## Print requests and operator queue

The operator queue separates **Active work**, **History** and **Workshop**.
Requester notes appear on the job. Use **Files** to review exact versions,
**History** for that print’s timeline, and **Add note** to include a note
with an approval or other status change.
Project tabs and queue history can be bookmarked. Bookmarks do not save form inputs.

Open the **Model** picker to browse by picture, keep a recommended set, or
leave the choice to the operator. A single model can be selected automatically;
a 3MF is preferred over an equivalent STL, not over unrelated designs.
Operators can mark a recommended set in **Manage**. Trusted accounts can
also choose exact managed files. Each
selection records a count per set (1–100, default 1); quantity is the number
of sets (1–100). A request retains the exact selected
asset and version IDs, a source-file metadata snapshot, and its preferences
even when a scan renames a project, finds a new version, or marks an old file
missing. An unavailable version is labeled as such; opening its historical
download returns 410, never a different indexed version. All managed
downloads check the indexed SHA-256 before streaming and return 409 if source
bytes changed without a rescan, even when file size and modification time
appear unchanged. Offline or partial NAS scans
do not erase requests or history. Print Pantry tracks decisions only: opening
or downloading a file remains a separate, manual slicer workflow.

**Request** shows the selected model and its colors without requiring a
source download. Change a color, keep the original or explicitly apply close
matches from offered stock. Examples on uncolored parts are not inventoried
filaments. Choose **Auto** to leave detail to the operator, or select
**Standard**, **Fine** or **Ultra-fine**. Detail is a preference, not a
guaranteed nozzle or print time.

After approval and assignment, **Prepare print** reviews the current job and
suggests only exact material/color matches from fresh loaded AMS slots. For
a printer configured as **Bambu Lab X1 Carbon**, download a separate Bambu Studio project
from a supported Bambu 3MF or up to 16 STLs (64 MiB total). Standard, Fine
and Ultra-fine start at 0.20, 0.12 and 0.08 mm layers. The operator confirms
settings and quantity locally. Choose or confirm a color for every unresolved
part before export; example colors never trigger AMS suggestions. Recheck plate layout, filament profiles,
purging and supports: custom process settings and toolpaths are not copied.
If the model or assignments cannot be converted safely, use the originals.
Print Pantry never slices, loads filament or sends a print.

**Track this print** opens the exact print, even if files still need to be
chosen. A submitted link and its later print share a tracking destination.
Until the operator confirms files, **Withdraw request** stops just your print,
not a shared import or anyone else's request. After confirmation,
requesters can view their own requests and cancel them while **requested**,
**queued** or **failed**. Operators can view all requests and the queue and
can cancel their own prints under the same ownership rule. The server enforces
this transition graph (no transitions out of a terminal state):

| Current state | Action | Next state | Who |
| --- | --- | --- | --- |
| requested | approve | queued | operator |
| requested, failed | decline | declined | operator |
| requested, queued, failed | cancel | canceled | owner, including an operator |
| queued | assign or unassign printer | queued | operator |
| queued, selected as next | start | printing | operator |
| printing | fail with reason | failed | operator |
| failed | retry | queued at end | operator |
| printing | complete | completed | operator |

An operator can add action notes, reorder all queued requests, and choose a
queued request as next before marking it printing. The queue contains only
queued requests; printing and terminal requests are not reorderable. Status
changes, queue order, and the selected-next pointer are committed together.
Queue-changing API calls use a monotonically increasing `revision`; send the
revision returned by `GET /api/requests/queue` as `expectedRevision` when
reordering or choosing next. A stale revision, outdated status, or changed
queue membership returns 409; reload the queue before retrying rather than
silently overwriting another operator's decision. Action history records the
actor and timestamp for every meaningful request change. Save or discard a
pending reorder before taking other queue actions. **Queue → Workshop**
shows read-only printer reports under your operator sign-in.

The backend serves the following authenticated routes without `/api`; Vite
rewrites the browser's `/api` prefix. `POST /requests` accepts `projectId`,
`model: {id, printVersion}`, `selected: [{assetId, versionId, count?}]` (source
access only) or `optionId` with `optionVersion`, `quantity`, and optional
`detail`, `variantNote`, `preference`, `modelColors` and `notes`. For a selected model
send up to 64 overrides as `{assetId, versionId, slot, kind: "swatch",
swatchId, swatchVersion}` or `{assetId, versionId, slot, kind: "custom",
hex: "#RRGGBB"}` or `{assetId, versionId, slot, kind: "original"}`.
Each slot must belong to a selected file version and occur
only once. The queue snapshots the original color, label and chosen color
on that file; these choices take precedence over the request default.
If both option and files are supplied
they must agree. Send a UUID `submissionKey` per intended print, reusing
it for retries of the same selection. The browser retains the key until the
form succeeds or a different payload is submitted. A replay returns the
existing request (200 instead of 201) without a second queue revision;
changed content or reuse on another submission route returns 409. Keys are
scoped to the signed-in user. Legacy clients that omit the key create a new
request on every POST. Legacy `material` and `color` remain accepted without
`preference`. `GET /requests` lists only the signed-in requester's own
requests, or all requests for an operator; `GET /requests/:id` returns details
and history subject to the same ownership rule. `PATCH /requests/:id` performs
the actions above. Send `expectedRevision` on mutations, `printerId` (or null)
for `assign` or optionally `start`, and a nonempty `note` for `fail`.
Both `fail` and `complete` require `attemptId` from the request's
`activeAttemptId` and the original `expectedRevision`. Refresh and confirm
again if either changes. Operator-only `GET /requests/work` returns active
requests (including queue positions), pending fulfillments, `selectedNextId`
and settings with the queue revision in one consistent snapshot.
Operator-only `GET /requests/queue`,
`PUT /requests/queue` (`orderedIds` must exactly match queued membership), and
`POST /requests/queue/next` (`requestId`) manage ordering and selected-next.
Unauthorized operations are rejected by the API, not just hidden in the UI.

`GET /requests?scope=active` excludes terminal requests. Use
`?scope=history&page=1&pageSize=20` (maximum 50) for terminal history.
Requester-only `GET /requests/mine?page=1&pageSize=20` returns that user's
active prints, pending file selections, waiting links and one page of terminal
history from the same database snapshot. `history.total` covers confirmed jobs
and closed submissions together; `history.items` and `closed` partition that page.
The unscoped list is retained for older clients.
Details include every attempt, including printer snapshots and failure reasons.
One named printer can run only one attempt at a time. No printer is required.
Approval automatically assigns the only printer marked **Available for jobs**.
With none or several available, the job stays unassigned. Operators can change
or clear assignments in the queue. Availability is a setting, not a live
connection check; assignment does not reserve or start the printer.
Approval, selection as next, retry and start verify managed file bytes outside
the queue lock, then recheck exact versions and snapshots under the lock.
If storage is offline, missing or changed, restore the indexed files before
retrying. A replacement version needs a new request, not a silent substitution.
Pre-upgrade selections containing non-printable files retain their history but
cannot start. The owner can cancel or the operator can decline them, even
if already queued, then a new request can specify eligible files.

For optional read-only X1 Carbon and AMS reports in the operator queue,
see [Local printer monitoring](docs/printer-monitoring.md). Monitoring is
off by default. To save loaded filament as swatches, choose **Settings >
Materials & colors > Import from AMS**. Only colors you mark available appear
in new requests. Use **Settings > Printers > Edit printer** to change availability
or delete a printer that is no longer assigned or monitored.

`GET /print-settings` provides the shared queue revision, material/color
swatches and (for operators) named printers. Operators `POST /swatches`
(`material`, `color`, `hex` as `#RRGGBB`, `available`) or `POST /printers`
(`name`, `available`, `model`: `x1c` or `other`), and `PUT` the same fields to `/:id` under each
resource to edit. Use **Settings → Printers** to select the model independently
of its display name. Legacy creates without `model` infer it once from the
name. Updates without `model` keep the saved model. Renaming a printer
requires a fresh preparation review, not a new assignment. Past attempts
retain the original name. `GET /projects/:projectId/print-options` lists named sets;
operators `POST` there or `PUT` to its `/:id` with `name`, `isDefault`,
`selected`, and optional `variantNote`. Choosing a default replaces the
prior default for that project. Include `expectedRevision` in every write.
Use the revision read with the draft, not a later background refresh. For
new submissions, send the selected option's `version` as `optionVersion`
and a palette choice's `version` as `preference.swatchVersion`. On a 409,
review the refreshed values before choosing again. Catalog metadata edits
likewise require the operator detail's `metadataVersion` and changed fields.
See [individual fulfillment](docs/import-queue.md#individual-fulfillment)
for submitting print preferences without picking files.

To reproduce the CI browser check, use Node 24.13.1, a built checkout
(`npm ci && npm run build`), and a **disposable** PostgreSQL 17 server:

```sh
PANTRY_E2E_ADMIN_URL=postgresql://pantry:development-only@127.0.0.1:5432/postgres \
PANTRY_E2E_BROWSER_PATH=/path/to/installed/chromium \
node scripts/browser-fixture.mjs
```

The account needs permission to create databases. Do not point it at a live
server. The runner creates a fresh random database, temporary stores and
synthetic operator, trusted requester and request-only accounts. It verifies
startup recovery of an abandoned scan, then indexes, copies and activates
15 generated projects spanning two catalog pages. Desktop and mobile Chromium
journeys exercise search, previews, downloads, queue ordering and print history.
Separate browser sessions race metadata and printer edits, replace print
attempts, change recommended sets and palette choices, and join an import
with over 100 submissions. A lost response is simulated **after** the API
commits. Recovery checks temporarily move a generated STL and replace the
fixture's intake directory, then restore them, publish and compare downloaded
bytes before confirming the linked print. Run with one worker and a fresh
fixture per suite; the tests change shared fixture state and never dispatch
to a printer. The runner removes its fixtures on normal exit. Use
`PANTRY_E2E_API_PORT` / `PANTRY_E2E_WEB_PORT` for alternate ports.

For a host browser with a containerized app, mount an empty host temporary
directory into the app and set **both** processes' `TMPDIR` to their respective
paths for that same directory. Publish the web port to host loopback only, set
`PANTRY_E2E_WEB_BIND=0.0.0.0` in the container and start the runner with
`--serve`. Once it prints `Synthetic fixture ready`, use that fixture's host-side
`managed` directory for `PANTRY_E2E_SYNTHETIC_LIBRARY_ROOT`, the generated
`browser.json` password for `PANTRY_E2E_PASSWORD`, `PANTRY_E2E_SYNTHETIC=1`,
`PANTRY_E2E_BASE_URL=http://127.0.0.1:<published-port>` and your installed
`PANTRY_E2E_BROWSER_PATH` to run `npm run test:browser` on the host. Stop
`--serve` with SIGINT or SIGTERM. Start a new `--serve` process and use its
new credentials and paths for each clean run. No existing library or `.env`
is required.

## Development container

The image uses Microsoft's Node/Bookworm dev-container base rather than the
minimal Node slim image. It includes Git, GitHub CLI (`gh`), curl/wget, jq,
ripgrep, OpenSSH, Bash/Zsh, Python 3, native build tools, and standard shell
utilities. Node **24.13.1** and its bundled npm are copied from the pinned
official Node image, so the broader development base does not change the
repository's runtime version.

Docker Engine with Compose is required. Copy `.env.example` to ignored `.env`
and set `HOST_NPM_CONFIG_FILE` to the absolute path of your existing npm user
configuration (find it with `npm config get userconfig`). Compose refuses to
start without this file; it must be nonempty and readable by the container's
`node` user. This file is mounted **read-only at runtime**, not copied into
the image or build context. If your
registry depends on additional proxy environment variables, set
`HOST_NPM_PROXY_ENV_FILE` to an external, untracked environment file with
`HTTPS_PROXY`, `HTTP_PROXY`, and/or `NO_PROXY`; never commit or paste its
contents into logs. If a custom CA is required, set `HOST_NPM_CA_FILE` to its
external PEM bundle; it is mounted read-only and used by npm and Node TLS.
Do not commit these files or replace your configured registry. Package
installation runs as the non-root `node` user after the container starts,
never during image build. Local `npm ci` uses your configured registry; the
lockfile has no registry-specific tarball URLs. GitHub-hosted CI uses the
runner's configured registry, not your machine's private config.

### Local storage rehearsal

To rehearse NAS-style storage without accessing the NAS or your original library,
create three separate directories on the **Docker host** and configure ignored
`.env` with their absolute paths:

```dotenv
DEV_POSTGRES_HOST_PATH=/absolute/dev-storage/db
LEGACY_LIBRARY_HOST_PATH=/absolute/dev-storage/legacy-library
MANAGED_LIBRARY_HOST_PATH=/absolute/dev-storage/managed-library
```

Put copies of sample projects in `legacy-library`; Compose mounts it read-only.
Keep the managed destination separate and initially empty. `db` is PostgreSQL
17's private data directory, not a SQL dump folder; do not place project files
there. Use a local filesystem for database data, not an SMB-mounted share.
When `DEV_POSTGRES_HOST_PATH` is blank, development retains its existing
`pantry_pg_data` named-volume behavior. This setting does not affect production.

Recreate/reopen the dev container after changing paths. An empty database
directory initializes fresh development and test databases; it does **not**
transfer accounts or data from the previous volume. The old volume remains
untouched. `npm run dev` applies migrations and seeds the development account
as described above. Tests still target the separate `print_pantry_test` database.
Uploads remain in workspace `.pantry-data/intake`, outside these three folders.

For this disposable development rehearsal, the database and managed-library
output may be reset together and rebuilt by importing the unchanged legacy
fixture. Preserve the legacy fixture; it is the repeatable input, not reset
output. Verify the configured targets are the designated local test storage
before each reset, and do not extend this permission to production, shared
storage, or changed/unverified paths. Stop workers first, account for retained
intake/recovery state outside these folders, and stop PostgreSQL before touching
its physical data directory. A reset deletes development accounts and catalog
history; startup migrations and development seeding recreate only initial state.

For a reversible filesystem checkpoint, stop the app **and PostgreSQL** before
copying database data. Capture the database, managed library, and intake storage
together so catalog records and retained files stay consistent; retain the same
legacy sample files too. Restore only while the services are stopped and use the
same PostgreSQL major version. Do not copy or replace a live PostgreSQL data
directory. These local folders test the layout, not actual NAS mount or network
failure behavior.

The host Git config defaults to `$HOME/.gitconfig`; set `HOST_GIT_CONFIG_FILE`
in `.env` if you use another location, such as `$HOME/.config/git/config`.
Compose requires an existing regular file and mounts it **read-only** at
`/run/pantry-host-gitconfig`. Git includes it through the container's system
config, so host identity and preferences are available to Dev Containers,
`docker compose exec`, and SSH sessions. The file is never copied into the
image. Container-global and repository-local settings can override these
defaults without modifying the host file. Only `/workspace` is trusted for
host/container bind-mount ownership differences; no wildcard trust is added.

Host-specific paths in Git config do not become portable automatically:
additional `include` files, global ignore files, signing programs, and macOS
credential-helper executables need container-compatible paths or explicit
read-only mounts. Do not mount your whole home directory or private keys.
VS Code Dev Containers provides its own host credential-helper and SSH-agent
forwarding; plain Compose/SSH sessions can use the opt-in SSH-agent forwarding
described below. GitHub CLI authentication is separate and is not copied from
the host.

The development Docker image only installs Debian packages. If a later
**production build** runs `npm ci` in a Dockerfile, supply the same external
config as a BuildKit secret and mount it only for that `RUN` step (for example,
`RUN --mount=type=secret,id=npmrc,target=/home/node/.npmrc,uid=1000,gid=1000
npm ci`), with a separate secret-mounted CA when needed. Do not use `ARG`,
`ENV`, or `COPY` to put npm credentials in image layers. A production build
must fail if the configured feed is unavailable; it must not retry via public
npm.

Supply `SSH_AUTHORIZED_KEYS_FILE` as the absolute path to an **untracked
host-side public** authorized-keys file (one public key per line). It must be
a regular readable file. No private key or personal SSH configuration belongs
in the repository or image. Without a key file, the container still starts but
accepts no SSH login. Example with your own public key only:

```sh
mkdir -p "$HOME/.config/print-pantry"
cp "$HOME/.ssh/id_ed25519.pub" "$HOME/.config/print-pantry/authorized_keys"
# Set the absolute path of that file in your ignored .env:
# SSH_AUTHORIZED_KEYS_FILE=/absolute/path/to/authorized_keys
docker compose -f compose.dev.yml up -d --build
docker compose -f compose.dev.yml ps
docker compose -f compose.dev.yml exec -u node app npm ci
docker compose -f compose.dev.yml exec -u node app npm run build
docker compose -f compose.dev.yml exec -u node app npm test
```

Open **http://127.0.0.1:5173** for the shell and
**http://127.0.0.1:3000/ready** for API readiness. The host binds web
(`WEB_BIND_ADDRESS:WEB_PORT`, default `127.0.0.1:5173`), API
(`API_BIND_ADDRESS:API_PORT`, default `127.0.0.1:3000`), and SSH
(`SSH_BIND_ADDRESS:SSH_PORT`, default `127.0.0.1:2222`). Change a port in
`.env` if already occupied; Compose reports a bind error rather than stopping
another process. PostgreSQL is reachable only inside the Compose network.
Development database data, SSH **host keys**, npm cache, and `node_modules`
have separate persistent Docker volumes. The optional `LEGACY_LIBRARY_HOST_PATH`
mounts a host directory at `/mnt/legacy-library` **read-only**; its default is an
empty synthetic directory. Do not use a real library for tests.

Open this repository using **Dev Containers: Reopen in Container**. The
`.devcontainer/devcontainer.json` joins the same Compose application with
`/workspace` as the workspace and `node` as the remote user. Container creation
runs `npm ci`; the app service stays available without starting watchers.
Run `npm run dev` in the container to build shared packages, migrate, seed the
local account, and start the API/web watchers. After image or mount changes,
use **Dev Containers: Rebuild Container**, or recreate the app with
`docker compose -f compose.dev.yml up -d --build app` and then restart
`npm run dev`. Rebuilding the app preserves the database and other named
volumes.

Dev Containers also loads `.devcontainer/compose.yml`. It declares the CLI's
generated feature directory under `${TMPDIR:-/tmp}/devcontainercli/container-features`
as an additional build context. Compose 5.6 / Buildx 0.37 require explicit
filesystem read access when VS Code generates `Dockerfile-with-features`
outside the repository; without this context, a rebuild (including **Rebuild
Container Without Cache**) fails with `additional privileges requested` and
`--allow=fs.read=.../Dockerfile-with-features`. This grants access only to the
generated feature directory, without disabling Bake's filesystem checks.
Plain Compose commands continue to use only `compose.dev.yml`; the extra
context is needed only for Dev Containers builds. On macOS/Linux, keep
`TMPDIR` consistent between VS Code and Compose (the default is sufficient).

For an SSH-based agent workspace, use a client key matching the public key
supplied above:

```sh
ssh -F /dev/null -p 2222 -i /path/to/private-key node@127.0.0.1
cd /workspace
npm run typecheck
```

SSH runs a real OpenSSH daemon. Only public-key login for `node` is enabled;
password, keyboard-interactive, and root login are disabled. Its host key is
generated at runtime in a Docker volume. Verify the fingerprint on first
connection by a trusted local channel rather than disabling host-key checks.
Forwarding an SSH agent is disabled by default. To opt in, set
`SSH_ALLOW_AGENT_FORWARDING=true` in `.env`, restart the app container, and
use `ssh -A`; never mount a private key into the container.

If startup fails, check `docker compose -f compose.dev.yml logs app db`. A
package-registry error usually means the host npm config was not mounted or
cannot be read by `node`; a 503 from `/ready` means PostgreSQL is unreachable.
If an old volume predates the test database initialization, create a **new
isolated** Compose project rather than deleting unrelated database data.
Do not run `docker compose down -v` on a project containing data you want to
keep.

This repository has no open-source license selected yet.
