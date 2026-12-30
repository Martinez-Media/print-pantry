# Manual imports: testing checkpoint

Household users submit URLs; operators acquire files manually and publish
reviewed projects into separate managed storage. No site credentials or AI
key are required. There is no automatic MakerWorld download or automatic
printing. The legacy library stays read-only; adopting existing projects into
managed storage is a separate, explicitly approved copy-first workflow.

## Try it

Start the app with `npm run dev`. Startup applies the versioned migrations.
Use the existing operator account, and create a requester with the documented
account-provisioning command if you do not already have one.

For a new project you already downloaded, choose **Add to library**, optionally
paste the link, and select files or ZIPs. **Review files** checks for matches, saves the
originals, and suggests a layout. It does not publish. If the link already
exists, no files are uploaded. For a link without files, use **Check source**.

1. As a requester, choose **Request from a link**.
2. Enter a complete source URL, optional title, and notes.
3. Check the source, review existing-project or pending-import matches, then
   explicitly submit or join the existing import.
4. Open **Model links** and reload. The request and notes should remain.
5. As an operator, open **Model links**. Open the source website in a new tab.
6. Download a small model yourself, then choose **Accept and add files**.
7. Select the ZIP or individual files and choose **Review files**. Storage
   preparation, uploading and organization run together. Start with test files.
8. Check the suggested project title and metadata. Inspect the
   proposed paths, warnings, and duplicate matches. Adjust paths or exclude
   independent files as needed and save the plan. At least one model/CAD/print file must
   remain selected. Files cannot change extension during organization.
9. Choose **Publish to library**; explicitly acknowledge duplicates if present.
   If someone requested a print, use **Choose print files** to continue that
   request in Queue. Confirming files does not approve or start the print.
10. Reload during intake and confirm uploads, metadata, plan, history, and
    originals survive. Removed uploads stop participating in the plan but
    remain downloadable by operators as retained originals.
11. As a second requester, submit a different slug/locale/profile URL for the
   same MakerWorld model. It should join the same active import, retaining
   that person's source URL, selected profile, and notes.
12. Requesters should see only their own submissions and notes, not the operator
    upload workspace. Operators see
   all associated submissions. Operator decision notes are shared with
   followers who have file access; private requester notes are not copied into
   published project metadata.
13. Verify legacy-only projects remain unavailable in the live catalog until
   separately activated. Legacy files and physical layout stay unchanged.

Useful example:

```text
https://makerworld.com/en/models/2747706-universal-drill-bit-holder-fits-kobalt-more?from=search#profileId-3048005
```

Known-site matching recognizes MakerWorld, Thingiverse, Printables, and common
Thangs model URLs. Matching is offline. Separately, when you leave the URL
field, `POST /api/imports/title` can request the canonical public model page
over HTTPS to suggest an editable title. It sends no cookies, query string,
profile, notes or files. It reads up to 128 KiB with a 3.5-second deadline
and follows at most two same-origin redirects for that model. Blocked or
missing titles fall back to the link text or selected filename.
Unknown websites are accepted without contacting them.
Their query parameters and fragments are retained because they may identify
the model or desired variant.

If the source already belongs to a catalog project, open that project first.
The intake form permits an explicit additional-import submission when needed;
it never automatically merges or overwrites existing files.

Active imports are shared by normalized source identity. Concurrent posts
cannot create separate active imports for the same identity. Repeat network
submissions reuse a per-payload idempotency key, retaining notes only once.
An operator cancel/decline closes the shared import for everyone; requesters
cannot close another person's work by canceling a shared record.
For decline or cancel, send the operator view's `membershipVersion` as
`expectedMembershipVersion` alongside `expectedRevision`. If another person
joins, refresh and review the submissions before confirming again. A join
does not invalidate the prepared file plan.
For imports with more than 100 submissions, follow `nextSubmissions` via
`GET /api/imports/:id?submissions=<encoded cursor>` until the final page
returns `membershipVersion`. A join invalidates outstanding cursors. Refresh
and review the full list again on 409.

## Individual fulfillment

`POST /api/imports` accepts `intent: "save"` (the default) or `"print"`.
For a new save-only link, operators can send `startReview: true` and their
`X-Expected-Operator` ID to start in `awaiting_files`. Existing matches
return 409 instead of joining. Preparation, upload, planning and publication
use the same revision checks as manual intake.
Only print submissions include `print: {quantity, preference, variantNote?}`.
Use `preference: {kind: "operator"}`, `{kind: "swatch", swatchId, swatchVersion}` or
`{kind: "special", description}`. Swatches must be available at submission;
later edits do not change the saved colors. Profiles, notes, preferences
and resulting request IDs belong to individual submissions, not to everyone
sharing an acquisition. Supply `projectId` for a specific managed source
match. Print intent links directly when there is one available match;
choose explicitly if more than one exists.

For a managed project without a suitable option, `POST /api/fulfillments`
with `projectId`, UUID `submissionKey`, `quantity`, `preference`, optional
`variantNote` and `notes`. No URL is needed. Reuse the same key for retries
of identical content only.

`GET /api/fulfillments/:submissionId/receipt` follows one submission before
and after publication and confirmation. Only the owner or an operator can
read it. `POST /api/fulfillments/:submissionId/withdraw` with `{}` withdraws
the caller's pending print, never the shared import. It invalidates earlier
shared decisions. After file confirmation use the print's cancellation action.

`GET /api/fulfillments` lists unconfirmed print submissions with a linked
project (own only for requesters). Publication makes them ready without
creating a print request. An operator confirms via
`POST /api/fulfillments/:submissionId` with `projectId`, queue
`expectedRevision`, exact `selected: [{assetId, versionId, count?}]`, and
optional `optionId` with `optionVersion`, and `variantNote`. A repeated identical confirmation
returns the original request, even after a lost response. Changed selections
conflict. Save-only submissions never become print requests.

For all new print requests, links and confirmations, use the `version` of
the reviewed swatch from `/api/print-settings` or named option from
`/api/projects/:id/print-options`, including recommended options. Missing
or stale versions return 409. Reload and choose again rather than silently
replacing the version on an existing draft.

## Guided legacy library import

Open **Settings > Library > Advanced > Bulk import** (`/import-library`) as an operator.
Configure separate `LEGACY_LIBRARY_ROOT`, `IMPORT_STORAGE_ROOT`, and
`MANAGED_LIBRARY_ROOT` directories. No catalog scan is required. Opening the
page lists recent sessions; **Browse folders** explicitly starts discovery.
For large libraries, enter a relative path in **Start in a folder** before
browsing. Discovery limits apply to that subtree. Changes in unselected folders
do not invalidate a prepared project.

1. Expand/search the tree and select project roots. A checked folder is one
   project including all its descendants. Suggestions are optional. Roots cannot
   overlap; replacing selected children with a parent requires confirmation.
2. Choose **Standardize** or **Keep layout**, then **Review organization**.
   Ancestor folders propose editable categories without assuming fixed depth.
   Independent files get readable names and deterministic format folders.
   **Standardize** also cleans repeated `+` separators in clear word sequences
   (`Desk+Cable+Clip` becomes `Desk Cable Clip`) before AI review. A single
   plus, `PLA+`, signed measurements and ambiguous names stay intact. This
   cleanup skips backup filenames and variant directories. Collisions still
   require operator review. Existing published projects are not renamed.
   Linked model/texture and HTML resources retain relative names/layout together;
   unsafe linked names block preparation rather than breaking references.
3. Edit names, categories, and independent destination paths. Expand **Files**
   for original/proposed mappings. Save project edits before preparation.
   STEP/STL files with the same normalized stem and variant directories can
   share a friendly stem. Signs, dimensions, leading zeros and revision tokens
   remain significant. Unique pairs appear together across format folders.
   File lists use English natural order with the exact path breaking ties
   (for example, `Part 02` before `Part 2`, then `Part 10`).
   Ambiguous matches remain separate and require review. The evidence section
   identifies source URLs and authors from recognized sidecars, including
   Thingiverse README export headers and their older URL/license bylines.
   It ignores unrelated links in the body and quotes explicit README print
   instructions for review without selecting files. It distinguishes
   verified 3MF model packages from those with recognized slicer settings or
   toolpaths. No slicer is launched, and nothing is exported or downloaded.
   Guided review also checks short file headers for clear contradictions
   (such as a PNG named `.stl`, HTML download pages, or STEP named `.3mf`).
   Affected projects are blocked. Deselect them or correct a separate copy
   and start a new import. This check does not certify printability.
4. Choose **Prepare files**. The worker retains and hash-verifies each project's
   originals and recovery manifest before creating its organized copy. Reload
   the saved `?session=...` URL to resume or observe progress.
5. **Files organized** means the copies are staged and not yet in the live
   catalog. Choose **Publish to managed library** to verify and register the
   approved paths. Indexed projects keep their IDs, asset IDs and current
   version IDs; unindexed folders get new identities. Resolve overlaps with
   indexed or previously published folders before publishing. Managed paths
   use `projects/<id>-<slug>`; a new import after rollback uses the next
   numbered suffix if the original path is recorded as a retained copy.
6. Use **Verify managed copies** to compare the catalog, manifest and file bytes.
   If interrupted, reload the session; a running operation resumes from its
   journal. If verification fails, resolve the reported obstruction and choose
   **Resume publication**. Nothing overwrites a conflicting destination.
7. **Restore original locations** verifies the original and managed copies before
   moving the catalog entries back to legacy paths. Rollback retains both
   copies on disk and preserves IDs. Before rollback starts, it checks every
   published project for working folders, private drafts, published edits and
   customized print requests. Resolve any working folders or private drafts
   first. Published edits and generated print files must stay in managed
   storage. Canceling a request retains its generated file, so it still
   blocks restoration. **Verify managed copies** can succeed even when these
   files prevent restoration: verification checks their integrity.

Publication and rollback commit one project at a time. Each project is
checked again under lock before switching locations. Changes to bytes or
catalog locations stop rollback for review. A failed batch can have
already published projects; the session lists them and lets you restore them.
This guided workflow is separate from advanced adoption. No source files,
recovery copies, or managed copies are automatically purged.

### Review published projects

Operators can open **Library → Review names** or start with a
project's **Manage → Review names** link. Select up to 20 managed projects (250 files)
across searches. **Compare locally** saves a private review, not a catalog edit.
It compares recorded hashes, normalizes obvious spacing and encoded separators,
and verifies up to 128 MiB of binary STL files (32 MiB each) before comparing
triangle records without their headers and coordinate spans. Skipped STL files
are counted. Equal spans do not establish scale or units. Matching parts do
not establish duplicate projects, especially when slicer packages differ.

**Get AI suggestions** requires separate confirmation and a configured default.
Only selected titles, categories, file labels, kinds, proposed labels, local
comparison summaries and review-local keys are shared. No archive names,
storage paths, hashes, images, file contents or operator notes are sent.
The model returns incremental findings with evidence, not a replacement plan.
Each review permits a single inference. Refresh after an interrupted request;
starting a new review can incur another charge. Local decisions are available
after an interrupted request times out. Only the creating operator can reopen
the review; the most recent 20 are listed. Retain the review URL for older ones.

The summary separates changes you accepted from names you can still choose
and files that need a closer look. **What we checked** lists projects and
comparison details. Review each pair separately. **Use this name** changes
the name in your library, never on disk. English translations need explicit confirmation;
manual English titles take precedence over review titles in English mode.
File labels follow the current version. Existing downloads retain their
original filename, path and bytes. Linked resources and backups cannot receive
file suggestions. New requests use current display labels; historical selections
remain snapshots. Under **Already reviewed**, **Undo** removes the approved
override without undoing other edits. A changed inventory blocks new approvals:
start a fresh review. **What to compare** shows the files behind a check.
**Mark reviewed** closes the check without changing files or merging projects.

### Optional AI organization

Before **Prepare files**, **Generate proposal** appears alongside the AI review
actions. Without a usable configured default, **Configure AI** links directly to
**AI settings**, retaining the import session in the return link. The page checks
settings on load but never starts inference automatically. Already prepared
sessions remain immutable; start another import to try a different organization.

1. Add an OpenAI or GitHub Copilot SDK provider profile. Enter the credential,
   choose **Connect and load models**, select a model and choose **Save as default**.
   Multiple profiles are supported (up to eight). All settings are operator-only
   and site-wide. Saved credentials are never returned to the browser.
2. Set per-request input-character and output-token limits. Account discovery
   is not a guarantee that every OpenAI model supports structured Responses;
   unsupported requests fail without changing the plan. Copilot reports image
   capabilities; OpenAI's model list does not, so image support requires explicit
   operator confirmation. Replacing credentials clears cached models/defaults.
3. Optionally expand **Preview selected models** for STL/3MF geometry. This reads
   selected source files locally without sending them to a provider. With image
   sharing enabled for the site default, the camera button attaches the current
   view as PNG. Review/remove attached thumbnails before sharing. At most three
   images, each up to 1024 pixels and approximately 1 MB, are accepted; browser
   captures are capped at 768 pixels. No image is sent automatically.
4. Choose **Generate proposal**, then confirm the popup approving inventory/render
   sharing and acknowledging that usage charges may occur. Canceling sends no
   inference request. Generation uses the site default without displaying its
   provider/model details in the import; change the default in **AI settings**.
   Preparation and manual edits are locked while the request runs. Only selected
   project roots, titles, categories, relative file names, sizes, destinations,
   immutable IDs, and attached renders are sent. No model binaries, document
   contents, credentials, or broad library inventory are included.
5. Review **AI alternative** beside each current file destination. Only changed
   destinations have an alternative; current destinations are selected initially.
   Choose current or AI per file, or **Select all AI changes**, which is enabled
   only when a ready proposal contains changes. Changed project
   titles/categories have a separate opt-in; bulk selection includes these too.
   **Keep all current** clears the choices. **Apply selected changes** validates
   the combined destinations atomically and updates only those choices. A mixed
   selection with collisions leaves the saved plan and proposal unchanged.
   Apply or clear pending choices before preparing files. Only the saved plan
   changes; nothing is copied or published by accepting AI changes.

Requests and results persist in the import snapshot. Replaying a request ID
returns the saved result without inference, including failures. Pending requests
after a process crash are not automatically retried; a deliberately new request
can incur another charge. There are at most 20 distinct AI requests per session,
no automatic SDK retries, and a 90-second request timeout. These limits are not
a currency spending cap; configure provider-side budgets too. Invalid output,
timeouts and provider failures retain the deterministic/current plan. Manual
edits or selection changes invalidate the current suggestion. Proposals cannot
drop/add files, change extensions, break linked layouts, or escape portable
destination paths. Project split/merge, tags, document enrichment, and exact
reference-script parity remain outside this checkpoint.

The AI compares the original folder and file names with current titles and
destinations, including deterministic cleanup and saved edits. Protected files
are marked `locked`; the server also checks their paths independently. The
review can offer conservative title formatting (spacing and encoded separators),
not a replacement title or translation in place of the original. English display
titles remain separate, and an existing reviewed translation takes precedence.
Evidence-backed corrections must use the standard `models/`, `images/`,
`docs/`, `exports/`, and `zip/backup/` buckets and recognized root sidecars,
preserving meaningful variants. ZIPs and explicitly identified backups share
`zip/backup/`; proposals that change a backup destination or filename are rejected.
It discourages invented taxonomy and additional archive/link/format-only folders; uncertain
files stay put. Linked projects and keep-layout choices override all path edits.
For new standardize proposals, the server checks folder moves against the same
rules used to file the original inventory. A wrong-folder move rejects the whole
proposal and leaves the reviewed plan unchanged. Filename cleanup can keep a
custom folder, and a suggested correction to the standard folder still needs
your approval. Grouping within that folder remains a review decision. These
checks do not reclassify manual edits or previously saved proposals.

Provider adapters disable agent tools and instruction discovery. Copilot runs
in a disposable directory with separately configured credentials and no editor
login or inherited application secrets. Provider retention and billing policies
still apply; OpenAI Responses use `store: false`, not a claim of zero retention.

API additions (all operator-only): `GET /api/admin/ai`,
`PUT /api/admin/ai/providers/:id`, `POST /api/admin/ai/providers/:id/models`,
`DELETE /api/admin/ai/providers/:id`, `PUT /api/admin/ai/default`,
`POST /api/library/imports/:id/ai` (`expectedRevision`, `requestId`, `images`,
optional `providerId` to override the site default),
`POST /api/library/imports/:id/ai/apply` (`expectedRevision`, `requestId`, optional
`selection: {fileIds, metadataKeys}`; omission accepts the entire proposal), and
`GET /api/library/imports/:id/files/:fileId/geometry`. Settings mutations use
`expectedRevision` too. Images are `{fileId, data}` with base64 PNG bytes.

Discovery limits: 20,000 entries, 10,000 files, 24 levels. Batch limits: 100
project roots, 20 GiB of selected bytes. Each project-relative destination,
including preserved empty directories, must fit the intake portability limits
(12 components, 700 characters, 200 bytes per component). Generated staging
and managed project prefixes do not count toward these limits.
The managed root `project.json` is reserved for the recovery manifest.
For unlinked projects, the original root sidecar is retained as
`docs/source-project.json`, even with **Keep layout**. A preserved directory
using that reserved root name blocks preparation during review.
Unselected files stay outside the batch. Symlinks/special entries are never
followed. OS metadata and `LEGACY_LIBRARY_IGNORED_DIRS` are excluded.

Recovery is outside the live library, under `IMPORT_STORAGE_ROOT`:

```text
legacy-imports/<session-id>/
  originals/<project-key>/<file-id>
  recovery/<project-key>.json
  organized/<project-key>/<reviewed-relative-path>
```

The versioned manifest records original relative names, directories (including
empty directories), proposed metadata/paths, sizes/hashes, source fingerprint,
and any matching legacy catalog project rows. Original bytes use opaque IDs;
reconstruct the original tree from this mapping, not organized filenames.
Keep-layout staging recreates empty directories too. Retained copies are not
an independent backup: back up intake and PostgreSQL together.

The worker processes one project per tick under a per-session database lock
and resumes persisted queued work after restart. Changed source/storage identity
blocks preparation; start a new session for a changed inventory. Correct a
retryable storage failure and choose **Retry preparation**. Existing files are
never overwritten; conflicting bytes stop the operation. Retain recovery/staging
data when investigating failures. There are no pause/cancel controls yet;
queued preparation continues server-side after navigation.

### Shared operator API

All routes require an authenticated operator cookie, including agent clients.
Browser calls use `/api`; direct Fastify calls omit that prefix. Bodies are
strict JSON objects; no endpoint accepts arbitrary host roots.

| Method and path | Body / result |
| --- | --- |
| `GET /api/library/imports` | Configuration status and latest 10 session summaries |
| `POST /api/library/imports` | `{id: UUID}`; idempotent discovery creation |
| `GET /api/library/imports/:id` | Saved tree, selection, projects, state, revision |
| `POST /api/library/imports/:id/selection` | `{expectedRevision, roots: string[], layout: "standardize" or "preserve"}` |
| `POST /api/library/imports/:id/plan` | `{expectedRevision}`; deterministic review plan |
| `POST /api/library/imports/:id/edit` | `{expectedRevision, key: UUID, name, category: string or null, paths: [{id: UUID, path}]}` |
| `POST /api/library/imports/:id/organize` | `{expectedRevision}`; queue verified recovery/organization |

Use each response's revision in the next command; stale updates return 409.
Use project folder paths and file IDs from the saved discovery and plan.
`roots: [""]` is rejected. Select individual nonempty project folders instead.
Changing selection clears the plan. Prepared sessions are immutable. Public
responses expose relative paths, not configured host-storage paths.

## Storage and organization

Development defaults to the ignored `.pantry-data/intake` and
`.pantry-data/library` directories in the repository. Outside Compose, set both
`IMPORT_STORAGE_ROOT` and `MANAGED_LIBRARY_ROOT` to override them. In Compose,
set `MANAGED_LIBRARY_HOST_PATH` to an existing, application-writable host/NAS
directory; Compose supplies the corresponding in-container managed root. Production
requires both explicitly; the production Compose configuration supplies
independent persistent volumes by default. All configured roots, including the
optional `LEGACY_LIBRARY_ROOT`, must be separate, non-nested, and have no symlink components.
Only development setup can create missing writable roots. Production
requires existing directories. Manual intake records the resolved path,
device and inode of both writable roots at preparation. A missing or replaced
mount blocks storage operations, even across a restart. Restore the approved
mounts; do not create empty substitutes or edit recorded identities.

Published projects use:

```text
projects/1042-universal_drill_bit_holder/
  project.json
  README.md
  LICENSE.txt
  models/
  images/
  docs/
  exports/
   zip/backup/
```

Only needed directories are created. For independent files, recognized text README/license/credits
and source shortcut files stay at the project root. Other supporting documents,
including PDF/HTML, go in `docs/`; printer output goes in `exports/`. HTML is
download-only, never active application-origin content. 3MF containers remain
intact. Meaningful variants, linked models/textures, and HTML resources retain
their relative layout conservatively; filenames are not aggressively renamed
or AI-translated. ZIP and guided imports keep the entire linked tree, including
sidecars and support files, under `models/` for linked models (including OpenSCAD, CATIA,
SolidWorks and Inventor), or `docs/` for HTML without a linked model. If both
coexist, `models/` wins. Keep-layout imports retain the original tree instead.
Linked files cannot be individually renamed, moved or dropped during review.
For independent files, ZIP archives and explicit backups (backup/back-up names,
backup/backups folders, `.bak`/`.backup`, or trailing `~`) go in `zip/backup/`.
Redundant archive wrappers are removed, but meaningful variant subfolders remain.
Timestamps and version numbers alone do not identify backups. Linked-resource and
keep-layout protection take precedence. This applies to newly generated plans;
saved plans are not rewritten automatically. Uploaded ZIPs still follow the
existing extraction flow; this filing rule applies to files in the resulting plan.
The project directory slug is deterministic snake_case.
Categories and tags are metadata, not destination folders.

Common macOS, Windows, and Linux metadata is excluded by default when generating
a plan: `__MACOSX`, AppleDouble `._*` files, `.DS_Store`, Windows thumbnail
caches and `desktop.ini`, KDE `.directory` files, and recognized OS trash/index
folders. These files still count toward intake limits and remain in original
uploads; review can explicitly include one if needed. Ordinary hidden files,
source shortcuts, documentation, and model backups are not broadly discarded.
Included and Excluded sections show the current selection during review and
on published imports. Existing saved/published selections are not rewritten.

The browser stops the remaining batch when the intake workspace changes or
closes. Each file also sends `X-Expected-Operator` with the original operator
ID. The API rejects a mismatch with the authenticated operator (403), including
when another tab switches accounts. Canceling a browser request does not undo
an upload already accepted by the server. Refresh intake before retrying.

Every upload gets an isolated batch with the original bytes, hashes, receipt,
and recovery mappings. ZIP expansion uses opaque storage filenames while
retaining original paths in records. Originals remain outside the catalog,
including after an upload is removed. Rejected/uncommitted transient batches
are cleaned up; a successfully received batch can remain for recovery if
database registration fails. Retention is not an independent backup and there
is no automatic purge.

Limits are 256 MiB per raw upload, 512 MiB expanded per ZIP, 1 GiB each of
retained raw bytes and retained expanded/file bytes per import, 50 retained
uploads, and 1,000 retained files/ZIP entries. Removed inputs still count.
Paths have portable character, depth, and length limits; unsafe paths,
links/special entries, encrypted ZIPs, mismatched CRCs, excessive compression,
and conflicting archive paths are rejected. ZIP is the only extracted archive
format in this checkpoint. Review requests and generated manifests are bounded
to 8 MiB, including inventories with long Unicode paths.
Original upload names and ZIP entry paths are retained as metadata, not used
as extraction paths, so names containing characters such as `|` are accepted.
Traversal, absolute paths, backslashes, and control characters are still
rejected. Review proposes portable destinations: reserved characters and
trailing dots/spaces become underscores, and Windows device names get an
underscore prefix. Normalization collisions must be resolved by renaming or
excluding independent files; nothing is overwritten. Linked-file contents are
not rewritten, so unsafe or colliding linked names block processing. Fix the
source and its references together before retrying.

## Publication and recovery

States progress through **Submitted**, **Awaiting files**, **Ready for review**,
**Publishing**, **Catalog pending**, and **Imported**. Processing and publication
are request-driven, not background jobs. Revisions and database locks reject
overlapping changes instead of silently overwriting another operator's work.
Changing input invalidates the previous plan.

Publication reserves a bigint ID, copies verified files to private staging,
writes a manifest, and renames the complete directory into managed storage
before registering the catalog transactionally. The catalog cannot expose
a partially copied project. Duplicate source/hash matches require explicit
confirmation; no existing project is merged or overwritten automatically.

An interruption can leave **Publishing** or **Catalog pending**. Retry the
same import: the reserved identity/destination is reused and existing output
must match its manifest, ownership, hashes, and exact file inventory.
Unexpected/missing files are errors, not permission to overwrite them.
Originals remain downloadable to operators for recovery. Investigate errors
and restore expected storage rather than editing manifests to bypass checks.
If new duplicate matches appear, acknowledge them explicitly on retry.

For pre-upgrade imports with no recorded mount identity, verify the original
mounts and save the plan again before publishing. An older reserved import
can resume only from matching, already promoted output. If that output is
missing, stop and investigate the coordinated backup. New intake records
use a versioned JSON envelope that older releases do not understand. Do not
roll back to an older reader after accepting new intake writes without a
reviewed data recovery plan.

Legacy scans do not touch managed projects. A periodic managed-root drift
reconciler is a later milestone, so keep managed storage application-owned:
do not manually rename, edit, or delete its files. Back up the database,
managed library, originals, and legacy library together as described in
[production operations](production-operations.md).

## Managed project edits

To customize a plate, download the exact file and edit a separate copy in your
slicer. As an operator, open the managed project, choose **Workspace → Add or manage files**,
select the saved 3MF or an extra STL, and choose **Save private draft**.
Review the proposed name and download the draft to check it before choosing
**Publish** and **Confirm publication**. Publishing permanently blocks restoring
the original import. **Discard** hides an unpublished draft without freeing
storage or removing the save from the project's history limits.

Alternatively, use a [Bambu Studio working folder](#bambu-studio-working-folders).
Never edit the managed or intake folders directly. Neither manual uploads
nor working folders trigger a legacy scan, change the original manifest,
or rewrite links. Uploads create individual variants; working folders create
project snapshots.

All edit routes require an operator session, even for a requester who may
download published files. Use the same origin and host as the application.
For `/api/catalog/projects/:id/edits`:

1. `GET` returns `ProjectEdits` with a numeric `revision` and newest-first
   `edits` and `snapshots`. Project detail shows the current published files.
2. `POST ?name=plate.3mf&uploadKey=<uuid>&expectedRevision=<revision>` with
   `Content-Type: application/octet-stream` and the raw file body creates a
   private draft. URL-encode the basename. Send `X-Expected-Operator` with
   the operator UUID on upload, publish and discard to detect a changed
   sign-in before any decision, including retries. Retry a lost response with
   the same key, actor, name and bytes. Use a fresh key for each new save.
3. Review `name`, `publishedName`, `sizeBytes`, SHA-256 `contentHash`, and
   follow `downloadUrl` to inspect the actual bytes. Until publication,
   `publishedAt`, `assetId` and `versionId` are null; drafts are absent from
   catalog search, previews, print choices and other household accounts.
4. `POST /:editId/publish` or `POST /:editId/discard` with JSON
   `{"expectedRevision":1}` using the reviewed revision. All mutations return
   the updated `ProjectEdits`. On `409`, refresh and review again rather
   than automatically retrying with a new revision. Repeating an already
   completed decision has no further effect. Discard hides a draft, retains
   its private bytes for recovery, and cannot remove a published file.

Publishing a manual upload adds a separately selectable file, e.g. `plate (edit 2).3mf`,
with fresh asset and version IDs. Its version-specific download follows the
existing source access rules. Each earlier variant and print selection keeps
its own name, IDs and bytes. Registration updates the catalog immediately and
queues preview work only on first publication; it does not retarget print
options. Binary STLs over 250,000 triangles remain downloadable and selectable
but do not replace a working project cover. Guided verification
checks the original tree and registered additions separately. Restore to
legacy storage is blocked for projects with drafts or published additions:
discard outstanding drafts first; published additions cannot be rolled back
by restoring an earlier import.

Use one portable, non-hidden basename of at most 170 UTF-8 bytes. Limits:
256 MiB per file, 50 open drafts, 1,000 total saves and 1 GiB retained intake
per project, including discarded and published inputs. Binary STL checks the
triangle count against length; ASCII STL uses the bounded mesh reader (8 MiB,
250,000 triangles). 3MF inspection checks package structure and model XML
markers, not printer safety or preview compatibility. Inspect settings and
toolpaths in the slicer before printing.

### Bambu Studio working folders

Optional, off by default. The Linux API needs `PROJECT_WORKSPACE_ROOT` set
to a dedicated existing directory outside legacy, managed and intake storage.
`PROJECT_WORKSPACE_CLIENT_MOUNT_PREFIX` maps that directory to the operator's
absolute Mac path, for example `/Volumes/Pantry Work`. See the
[production setup](production-operations.md#working-folders-upgrade-0021).

1. Choose **Workspace** on a managed project. Under **Settings → Library → Workspace
   path**, optionally enter the absolute path of the mounted share, not a project
   directory. This browser stores the override separately per operator; clear it
   to use the server default. It changes displayed and copied paths only.
   Give write access to trusted operators only. The owner reviews and saves
   the changes regardless of which share user wrote them.
2. **Create workspace** preserves the managed project tree, not necessarily
   the original download layout. All available editable files are selected by
   default up to 100 MiB and 50 files. Larger projects start with **Choose files**.
   The generated root `project.json` stays registered for manual imports but
   is not a workspace source or part of an editable snapshot. That root name
   is reserved, even with different capitalization or as a directory. Nested
   files such as `docs/project.json` remain editable.
   Include any referenced scripts, models and supporting files yourself;
   dependencies are not inferred. You can also start empty and **Copy missing
   files** later. Copies verify pinned versions and never replace working files.
   Keep each workspace to 50 files and 150 entries including directories and
   hidden files, 1 GiB per copy and 256 MiB per file.
3. Finish saving, then choose **Refresh changes**. Opening the tab reads
   cached status only. Neither the server nor browser polls. Refresh compares
   regular files with current catalog paths, including scripts, README files,
   CAD and printer output. It ignores hidden, OS, backup and temporary names
   and rejects links and special files. Scripts are never run. Only previously
   tracked paths can appear as removed; files you left out are untouched.
4. Select individual changes and choose **Save selected as draft**. A changed
   or replaced file requires a fresh review. The private snapshot records
   the base version IDs and hashes, plus the selected changes. Unchanged
   dependencies are not recopied. STL and 3MF validation still applies.
   Publish or discard the pending snapshot before saving another. Publication
   makes the selected paths current together, including explicit removals.
   Prior bytes and existing print requests are retained; update affected
   saved print options manually. Discard keeps local files. Refresh again
   to review any remaining work.
5. **Reset workspace** creates a new tree. **Disconnect and keep files**
   removes only the binding. Both keep old files and drafts. Reopen the new
   path after resetting. Disconnect before restoring an import.

Operator API: `GET /api/catalog/projects/:id/workspace` returns availability,
edit revision, folder identity, mapped paths and check results. `POST` to
`/enable`, `/reset`, `/copy`, `/copy-files`, `/refresh`, `/save` or `/disconnect` with
`X-Expected-Operator` and JSON `expectedRevision`. Except for enable, send
the current `folderId`; copy also requires `assetId` and `versionId`. Enable
and reset take an optional `layout` (`tree` by default; `flat` for compatibility) and optional
`sources` array of `{assetId, versionId}`. Omit the generated root manifest
from `sources`; explicit requests to copy it are rejected. Copy-files requires
`sources`, uses the current layout and reports `copied`. An interrupted batch may leave
verified copies in place; check the folder and retry missing files. Only
the enabling operator can copy, reset, refresh or save. `/refresh` returns
`folder.reviewId` and `files` with `change` (`added`, `modified`, `removed`
or null). `/save` also requires that `reviewId` and a nonempty array `names`
of reviewed working file names. Read `/edits` and use its existing publish
or discard commands with the snapshot ID. Another operator can disconnect
and start a fresh folder.

## Project IDs

Projects now use database-generated bigint IDs. API and TypeScript project IDs
are decimal strings, including values beyond JavaScript's safe-integer range.
Account, asset, version, job/import-request, and print-request IDs remain UUIDs.

The migration maps existing UUID projects and both existing foreign-key paths
to numeric IDs without deleting catalog contents or print requests. Asset and
version IDs remain unchanged. Previously bookmarked UUID project URLs must be
reopened from the catalog; no UUID route aliases are retained.

The existing project folders are not renamed by this migration. New managed
imports use `<project-id>-<semantic_snake_case_slug>` as specified in the
[implementation plan](import-plan.md).

## API

All endpoints require the existing session cookie and mutation-origin checks.

| Endpoint | Purpose |
| --- | --- |
| `POST /api/imports/check` | Validate/recognize a URL and look up existing projects and an active import |
| `POST /api/imports` | Submit URL/title/notes with a UUID `submissionKey`; create or join an active import |
| `POST /api/imports/local` | Operator-only file intake with `X-Expected-Operator`, `title`, `submissionKey` and optional `notes`; no URL or published source association |
| `GET /api/imports?page=1&pageSize=20` | Paginated queue; requesters see their imports, operators see all |
| `GET /api/imports/:id` | Read an accessible import and its submissions/status history |
| `PATCH /api/imports/:id` | Operator `accept`, `decline`, or `cancel` with `expectedRevision`; decline and cancel also require `expectedMembershipVersion` and a reason in `note` |
| `GET /api/imports/:id/intake` | Operator intake state, persisted plan, configuration, and errors |
| `POST /api/imports/:id/prepare` | Prepare isolated intake storage with `expectedRevision` |
| `POST /api/imports/:id/files?name=…&uploadKey=…&expectedRevision=…` | Stream an `application/octet-stream` file body with a stable UUID upload key |
| `DELETE /api/imports/:id/files/:uploadId` | Remove an upload from active inputs with `expectedRevision`; retain originals |
| `GET /api/imports/:id/files/:uploadId/original` | Operator-only attachment download, including removed uploads |
| `POST /api/imports/:id/plan` | Generate/save deterministic plan with `expectedRevision`, metadata, and optional complete file edits |
| `POST /api/imports/:id/publish` | Publish/recover using `expectedRevision` and `confirmDuplicates` |

Decline/cancel require a nonblank reason. A stale revision returns HTTP 409;
refresh before deciding again. Notes are limited to 2,000 characters, titles
to 256, URLs to 2,048, and pages to 50 imports. Responses include up to the
100 most recent visible submissions and 100 most recent status events per
import; older records remain stored.

Intake mutations use the returned revision for the next request. Retry an
uncertain upload with its original upload key, name, and identical bytes.
Changed payloads under the same key return conflict instead of duplicating
input. Publication retries are idempotent. Decline/cancel is unavailable once
publication starts.

Existing-source lookup covers structured source associations and legacy
`projects.sourceUrl` values, including recognized MakerWorld/Thingiverse/
Printables URL variations. Unprocessed shortcuts do not participate until an operator discovers and
approves their source associations as described below.

## Existing-project source recovery

As an operator, open **Manage** to see linked URLs and the latest discovery results.
Paste a URL and choose **Add source** to preview it alongside local candidates,
or choose **Discover links** to inspect the saved catalog source URL and indexed
`.webloc`, `.url`, `project.json`, `metadata.json`, and `agentic-plan.json`
assets belonging to that project. Nested variants use catalog ownership, not
a guessed directory depth. Index new shortcuts before discovery.

XML and binary `.webloc` `URL`/`URLString` fields work without macOS tools.
Windows InternetShortcut files support UTF-8 and UTF-16. Recognized JSON source
fields include `sourceUrl`, `source_url`, managed `source.url`, and the legacy
organizer's `files[].sourceUrl`. Arbitrary README/HTML links are not treated
as sources. OS metadata/resource forks are skipped.

Nothing is fetched from websites and no library files are changed. Review
candidate URLs, model/profile evidence, malformed/unavailable sidecars, and
conflicting model identities. Profiles of the same model are grouped while
retaining their separate URLs and profile IDs in the evidence. Nothing is
selected automatically. Select only verified candidates and choose **Approve
selected links**. Approved associations immediately participate in
new-import duplicate checks; projects are never automatically merged.

Discovery previews and approvals persist in PostgreSQL, including provenance
and evidence hashes. Reopening **Manage** restores the latest preview.
Approval rechecks catalog ownership and selected sidecar bytes; a stale preview
returns conflict and requires rediscovery. Repeating the same approval is
idempotent; changing an already-approved selection requires a new preview.
Already-associated sources are shown without overwriting their earlier
provenance. All scalar metadata, including a null display source URL, stays
unchanged. Use the existing metadata editor to choose a display URL explicitly.

The per-project checkpoint inspects at most the first 100 indexed sidecar
records, 128 KiB per file, 256 URL fields, and 128 distinct source candidates.
Truncation is reported as a partial preview, not a claim of complete coverage.
Binary parsing bounds the object table and reads only root URL strings;
XML nesting is bounded and entity declarations/internal DTDs are rejected.
Bulk-library discovery and automatic approval are not implemented.

| Endpoint | Purpose |
| --- | --- |
| `POST /api/catalog/projects/:projectId/source-discovery` | Operator discovery and persisted preview |
| `GET /api/catalog/projects/:projectId/source-discovery` | Operator linked URLs (`links`) and latest `preview`, including approval state |
| `POST /api/catalog/projects/:projectId/source-discovery/manual` | Preview a supplied `{url}` with locally discovered links; does not approve it |
| `GET /api/catalog/projects/:projectId/source-discovery/:previewId` | Operator persisted preview |
| `POST /api/catalog/projects/:projectId/source-discovery/:previewId/apply` | Operator explicit `candidateIds` approval, with evidence revalidation |

## Library management: read-only reorganization preview

Operators can open **Settings → Library → Advanced → Selected projects**. The paginated
inventory distinguishes legacy and managed projects, shows catalog availability,
classification, file counts, and indexed bytes, and links to project metadata
and source recovery. Opening the screen does not scan the filesystem.

Select a small batch of legacy projects and choose **Preview reorganization**.
This saves a PostgreSQL snapshot, not a migration approval. The preview shows
legacy and proposed `projects/<existing-id>-<snake_case_title>` paths, exact
decimal-string byte estimates, available destination space, file/asset/version
mappings, and preserved metadata. Existing categories and source associations
remain in place; changing classification does not imply moving files. Internal
filenames, variants, linked resources, and empty directories retain their
relative layout rather than being reorganized by extension.

Each project has a clear inspection-status badge, file-check summary, and
separate **Current folder** / **Proposed folder** boxes. **Blockers** and advisory
**Notes** appear in separate groups. Under **Files**, paths are relative to those
folders; differing paths are shown explicitly. Sizes use readable units, with
exact byte counts available on hover and in collapsed technical details. Asset,
version, project, and snapshot IDs, full paths, and indexed hashes are kept in
technical details rather than repeated in the main review. An inspection-complete
badge is not content verification or migration approval.

Inspection is explicitly limited to 25 projects, 1,000 indexed files,
2,000 filesystem entries across the batch (including existing managed
destination directory entries), 12 relative-path components, and an 8 MiB saved
snapshot. Split a batch when limits are reported. No destination directories
are created. Current directory entries and descriptor-based file stats are
checked against indexed ownership, sizes, timestamps, and available inode/device
evidence. Hashes come from indexed versions: the preview does **not** rehash file
contents, copy files, or verify a new copy. Stat checks cannot detect every
content change, especially changes that preserve timestamps and sizes.

Blockers include unavailable storage, absent/inconsistent versions, missing or
changed files, unindexed non-OS files, unsafe/nonportable paths, reserved root
`project.json`, symlinks/special entries, case/Unicode collisions, overlapping
catalog boundaries, occupied destinations, and insufficient known free space.
Unknown files are not silently omitted. Unindexed OS metadata is ignored and
left in the retained legacy copy; already-indexed assets keep their mappings.
Missing approved sources produce a source-recovery warning. A running local
scan rejects planning; snapshots still require fresh verification before any
future activation.

Additional bytes are a **lower bound**, excluding manifest, staging, and
filesystem overhead. Originals remain in place and require extra storage;
retained copies are not independent backups. Project metadata, IDs, sources,
versions, and print-request snapshots are not modified.

The ten latest dry runs are listed for reopening after reload; a selected
snapshot is also bookmarkable through `/manage-library?plan=<id>`. Snapshots
are immutable historical previews, not live readiness guarantees. Generate a
new dry run after resolving blockers or changing files/metadata.

### Test this checkpoint

1. Use a small **synthetic** indexed legacy project first; approve its source
   through **Manage sources** if applicable.
2. Open **Settings → Library → Advanced**, select it, and generate a preview.
3. Review old/new paths, metadata, file mappings, checked-file counts, blockers,
   and space estimates. Managed projects cannot be selected through the UI.
4. Reload or reopen the saved URL; the snapshot should persist.
5. Confirm files remain in their original location and existing downloads and
   print requests still work. Do not approve migration until you have reviewed
   the separate workflow below.

All routes below are operator-only:

| Endpoint | Purpose |
| --- | --- |
| `GET /api/library/management?q=&page=1` | 50-project catalog page, summary counts, ten recent plans |
| `POST /api/library/reorganization-plans` | Save a dry run for explicit `projectIds` |
| `GET /api/library/reorganization-plans/:id` | Reopen the immutable dry run with current migration progress, if approved |

## Library adoption: copy, verify, activate, and restore

**Test a small synthetic legacy project first. Do not use the NAS as a test
fixture.** Obtain an independent, verified database/filesystem backup before
adopting real projects. Retaining originals is not a backup.

1. Generate and review an unblocked, complete dry run. Saved older previews are
   still historical evidence; generate a fresh one after any metadata, file,
   version, or storage change.
2. Under **Adopt into managed storage**, acknowledge the backup/retention
   requirement and review of notes and space estimates. Choose **Approve
   migration**. This creates a durable job only; no files are copied yet.
3. Choose **Copy and verify** for one project. Files and empty directories go
   into private managed staging, with an internal recovery manifest. The app
   freshly checks indexed hashes against source bytes, copied bytes, and source
   bytes again. Existing catalog rows do not switch. Legacy projects remain
   migration-only: they are hidden from normal browsing/downloads, and any
   historical print-request files remain `migration_required` until activation.
4. Choose **Activate managed copy**, then **Confirm activation**. Inventory,
   hashes, catalog evidence, root identity, and destination ownership are checked
   again. The verified directory is published at the proposed path and existing
   project/asset locations are updated transactionally. Project, asset, and
   version IDs, display metadata, sources, classifications, request history, and
   historical request-file snapshots are preserved. New paths resolve through
   those same IDs.
5. Reload the saved plan. Progress must persist without automatically repeating
   an operation. Open the project, inspect previews and metadata, download a file,
   and open an existing print request. Run a legacy rescan: the retained original
   must not become a duplicate project or replace the managed metadata.
6. To test recovery, choose **Restore legacy location**, then **Confirm
   restoration**. Both copies must still match the approved inventory and bytes,
   and current file identities/versions must be unchanged. The same working
   folder, draft, published edit and customized print restrictions as guided
   rollback apply. The catalog switches back to migration-only legacy storage
   without editing either copy. The
   project disappears from the live library; historical requests remain with
   unavailable files until another approved activation. Later display-metadata changes are retained,
   including across subsequent legacy scans. The managed copy remains in place.

Each project has its own status and last error. The job uses optimistic revisions
and a shared database advisory lock with scans and import publication. Concurrent
storage operations return a conflict instead of running together. Per-project
controls use synchronous requests; large projects may outlast proxy
timeouts. Refresh to inspect durable state before retrying. Refreshing or closing
the browser does not cancel work already running on the server.

An interrupted copy remains `copying`; **Retry copy and verify** recreates only
that journal's private staging directory and verifies the source again. An
interrupted activation resumes using the exact manifest/inventory/hash-verified
destination rather than overwriting it or allocating new IDs. Failures keep
migration-only legacy storage unchanged unless catalog activation has already committed. Never edit
manifests to force acceptance.

**Cancel remaining migration** requires confirmation. It cancels only pending,
copying, or copied projects; activated projects stay managed and can still be
restored. Private staging is retained. A verified final directory left by an
interrupted activation is moved to a journal-specific retained location before
cancellation commits. Metadata changes do not prevent abandoning unactivated
work. Start again with a new reviewed preview; canceled jobs are not reused.
Copy cancellation is between requests, not an interrupt of a running copy.

Storage must retain the approved absolute roots and filesystem identities.
Unavailable roots, changed mount identities, unsafe paths/links, extra files,
changed versions or bytes, overlaps, occupied destinations, insufficient reported
space, and durability errors stop the operation. Repair/review the underlying
problem rather than bypassing verification. Copies preserve internal layout;
only the root becomes `projects/<existing-id>-<snake_case_title>`.

The migration-only `project.json` records journal identity, approved metadata,
layout, hashes, and original paths. It is internal recovery evidence, not an
additional catalog asset, so migration/restoration does not create/remove asset
IDs or alter historical version records. The database remains authoritative for
metadata and source associations. Back up journals and managed storage together.

There is no automatic purge. `projects/.migration-<journal-id>` staging,
`projects/.retained-<journal-id>` cancellation copies, original legacy folders,
and managed copies retained after restoration consume storage. A restored
project's managed directory still occupies its proposed destination; a new dry
run deliberately blocks rather than overwriting it. Cleanup or relocating
retained copies requires separate operator review and verified backups; it is
not implemented by this workflow.

All migration routes are operator-only:

| Endpoint | Purpose |
| --- | --- |
| `POST /api/library/reorganization-plans/:id/migrate` | Approve with `expectedFingerprint`, `confirmRetainedCopies: true`, and `acknowledgeWarnings: true`; repeated approval returns the same job |
| `GET /api/library/migrations/:id` | Read durable per-project progress, revision, and errors |
| `POST /api/library/migrations/:id/projects/:projectId` | Explicit `copy`, `activate`, or `restore` with `expectedRevision` |
| `POST /api/library/migrations/:id/cancel` | Cancel unactivated work with `expectedRevision`; keep both copies |

## Bulk library initialization and CLI

The shared backend now supports library-wide initialization/adoption without
manually selecting 25-project batches. Index the existing library first: the
run freezes all currently registered legacy project IDs. Planning creates
individual, immutable previews in bounded work units; it does not copy files.
The initialization UI and CLI use this same service and durable runner. The API
must remain running; the utility is not an offline database/filesystem importer.

### First initialization / bulk workflow

1. Configure the final storage **before copying**. The development managed root
   defaults to `.pantry-data/library` under the mounted checkout, not the legacy
   mount or automatically the NAS. Production Compose uses a dedicated Docker
   volume by default. For host/NAS storage, supply separate, persistent bind
   mounts and matching `IMPORT_STORAGE_ROOT` / `MANAGED_LIBRARY_ROOT` settings.
   Neither root may be inside the read-only `LEGACY_LIBRARY_ROOT`.
2. Scan the existing read-only library. Its project boundaries, classifications,
   and app-generated IDs form the initial catalog; review uncertain boundaries
   and recover/approve sources where appropriate. This workflow does not guess
   new boundaries or automatically approve discovered URLs.
3. Open **Settings → Library → Advanced → Whole library → Plan
   existing library**. No manual 25-project selection is required.
4. Review the source and destination boxes, space estimate, totals, blocked/failed
   filters, and saved per-project previews. The run URL is bookmarkable as
   `/manage-library?adoption=<id>`; recent runs can be reopened after reload.
5. Acknowledge verified backups, retention, notes, and projects left behind.
   Choose **Approve batch copy and verification**. Progress updates automatically.
6. Wait for **Verified copies await activation approval**. Projects remain
   hidden from the live library. Check results, then **Review batch activation → Confirm batch
   activation** once for the verified eligible projects.
7. Check downloads, previews, metadata and existing requests on a small
   synthetic library first. A partial result is not a completed migration:
   resolve/report remaining projects rather than treating them as imported.
8. Pause/resume and retry a failed stage as needed. Cancellation retains copies
   and does not undo activated projects. Stopped runs with active projects offer
   confirmed batch restoration. Before starting, resuming or retrying restoration,
   the service checks every approved project for the same restrictions as guided
   rollback. A restored managed directory still occupies its proposed destination
   until separately reviewed cleanup.

### Utility

Build with `npm run build`, keep the API running, then inspect:

```bash
npm run library -- --help
```

The utility authenticates an existing operator against the API, keeps its
session in memory, and logs out on completion. Passwords are accepted only from
piped stdin, never as a command-line argument or saved configuration. Use HTTPS
except for loopback development. API redirects are refused. The direct API
default is `http://127.0.0.1:3000`; for the web proxy pass
`--url https://your-pantry-host/api`.

Example in **Bash**, with an interactively read password rather than a literal
secret in shell history:

```bash
read -r -s -p 'Operator password: ' PANTRY_PASSWORD
printf '\n'
printf '%s\n' "$PANTRY_PASSWORD" | npm run library -- plan \
  --username operator --password-stdin --wait
unset PANTRY_PASSWORD
```

`plan --wait` stops at plan review. It **never copies or activates**. Inspect the
returned run ID and fingerprint, then supply the same credential flags/password
stdin for later commands. These are command shapes; replace the uppercase
placeholders with reviewed values:

```text
status RUN_ID
items RUN_ID --status blocked
copy RUN_ID --fingerprint PLAN_FINGERPRINT --confirm-retained-copies --acknowledge-warnings --wait
activate RUN_ID --fingerprint PLAN_FINGERPRINT --confirm-activation --wait
pause RUN_ID
resume RUN_ID --wait
retry RUN_ID --stage copy --wait
cancel RUN_ID --confirm-cancellation --wait
restore RUN_ID --confirm-restoration --wait
```

`items` returns 50 outcomes and a next cursor; use `--cursor PROJECT_ID` to
continue. IDs and byte totals retain exact decimal strings. For automation use
`--json` and suppress npm wrapper banners with `npm --silent run library -- ...`,
or invoke `node apps/api/dist/library-cli.js` directly. `--revision` optionally
pins the expected run revision; otherwise the utility reads it before submitting
the command. `--wait` waits only for the current stage and never grants the next
approval. If a planning request times out, the error includes its request/run
ID: use `status` or `list` before creating another run.

Exit 0 means a successful request/current stage; exit 1 means invalid arguments,
API/transport failure, or failed session cleanup. Waiting returns **exit 2** for
blocked/failed/canceled projects, a partial result, or a pause. Read-only
`status`/`items` still succeed when reporting problems. Closing the CLI does not
cancel server work. The same plan can be created in the UI and controlled by the
utility, or vice versa; refresh before acting in another client.

Runs require separate **copy/verify approval** and **batch activation approval**.
`MANAGED_LIBRARY_ROOT` is the live library; the optional `LEGACY_LIBRARY_ROOT`
is migration-only. In Compose, configure `MANAGED_LIBRARY_HOST_PATH` for a
writable host/NAS destination and `LEGACY_LIBRARY_HOST_PATH` only for an old
read-only source. Leave legacy unset for a new installation. Normal catalog
and file endpoints never serve legacy content.

Index a configured legacy source explicitly from **Settings → Library → Advanced → Storage & recovery → Index
legacy library for migration** or the authenticated CLI command `index --wait`
before planning. Indexing does not run on startup or a timer. Its operator-only
status and trigger endpoint is `/api/library/legacy-scan`. Legacy boundary
overrides and source recovery live under each inventory row's **Show migration
tools**; after changing a boundary, index again before planning.
The runner continues eligible projects after independently blocked/failed
projects and explicitly reports partial results. Disk/root/database failures
pause the run instead. Pause/cancel takes effect between project operations;
closing a browser or restarting the API does not discard work. Existing
copy/verification, journal recovery, identity preservation, cancellation, and
restoration logic is shared with the per-project endpoints, not reimplemented.
Activation and restoration approvals cover only the currently eligible projects.
Retrying an earlier failed stage does not authorize newly verified copies or
newly activated projects; those require their own explicit batch approval.

Legacy scans are deferred while a bulk run is active or awaiting review so
routine scan timestamps cannot invalidate its reviewed evidence. New legacy
projects added after membership freezes are not silently included. Changed
files/metadata still fail verification and require a new reviewed plan.
Changed server storage configuration pauses existing work with an explicit
error. Finish or cancel the run before changing storage settings; do not move
approved roots underneath a running or paused adoption.

The library can exceed 25 projects or 1,000 total files; each individual project
still has the documented 1,000-file, 2,000-source-entry, 12-component and 8 MiB
preview limits. Oversized/ambiguous projects are explicitly blocked, not
silently truncated. Bulk destination checks stream directory entries without
imposing the small manual preview's aggregate managed-directory limit.
Source discovery/approval is not automatic; existing approved sources and
original shortcut files are preserved.

Operator API:

| Endpoint | Purpose |
| --- | --- |
| `POST /api/library/adoptions` | Save membership with a UUID `requestKey`; repeated submissions reopen that run |
| `GET /api/library/adoptions` | List the latest 20 runs |
| `GET /api/library/adoptions/:id` | State, revision, fingerprint, totals, counts, storage roots and errors |
| `GET /api/library/adoptions/:id/items?after=&status=` | Keyset-paginated project outcomes, 50 at a time, optionally status-filtered |
| `POST /api/library/adoptions/:id/commands` | Revision-protected approval, pause/resume, retry, cancel and restore |

Commands use `action` and `expectedRevision`. `approve_copy` also requires the
reviewed `expectedFingerprint`, `confirmRetainedCopies: true` and
`acknowledgeWarnings: true`; `activate` requires that fingerprint and
`confirmActivation: true`. Cancellation/restoration require
`confirmCancellation: true` / `confirmRestoration: true`. `retry` specifies
`stage: copy|activate|restore|cancel` and never updates approved evidence.
During planning there is no reviewed fingerprint yet. Omit `expectedFingerprint`
for commands such as `pause` rather than sending an empty string.
Storage roots are configured on the server, not supplied by the utility.

The runner starts with the API and is claimed through a separate PostgreSQL
advisory lock; only one server executes bulk work at a time. Actual filesystem
operations still take the existing shared scan/publication/migration lock.
Back up both new adoption tables together with migration journals and files.

## Subsequent checkpoints

1. Bulk source discovery and periodic managed-root reconciliation.
2. Optional AI suggestions for manual uploads. [Guided legacy imports](#optional-ai-organization)
   already support opt-in suggestions and work without a provider.
3. Collections and broader metadata management, plus separately approved cleanup
   of retained copies. Test a small synthetic library before approving any
   real-library adoption.

Automatic site acquisition remains a separate adapter capability; this
checkpoint supports manual intake from any website.
