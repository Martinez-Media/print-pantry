# Print Pantry MCP

Configure a Streamable HTTP MCP client with `https://<private-origin>/api/mcp`
and `Authorization: Bearer <key>`. Keep the key in the client's secret store,
not in committed JSON, tool arguments, or chat. The endpoint uses JSON responses
and does not issue session IDs or open server event streams.

## Enable and revoke

MCP is off unless `MCP_API_KEY_FILE` is set. Generate a unique 32-byte hex key
(`openssl rand -hex 32`) into a private file or credential store without
printing it to a transcript. Store only the corresponding SHA-256 digest
of the 64-character hex string (without its newline) on the server:

```text
<Print Pantry account UUID>
<64 lowercase hex characters: SHA-256 digest>
```

Use a dedicated account with the least access the integration needs. Obtain
its UUID from the signed-in account response (`GET /api/auth/me`) or from the
authorized deployment admin. A requester can search and submit requests but
cannot see the operator queue or create workspaces. An operator key grants
the listed operator operations; give it only to a trusted agent.

Keep the digest file outside Git, readable only by the API service account
and the deployment administrator. Point `MCP_API_KEY_FILE` at its absolute
host path for `compose.prod.yml` and recreate the API container. For a custom
deployment set it to the mounted path inside the container. Use private HTTPS
in production. For non-production HTTP development use a loopback address,
not a network-exposed development server.

One key is active per deployment. To rotate, replace the digest file, recreate
the API and update the client secret. Remove the setting and recreate the API
to turn MCP off. Disabling the associated account immediately blocks its key;
re-enabling that account restores access unless you rotate or remove the key.
Browser sign-out and browser-session revocation do not revoke API keys.

## Discover and execute

The server advertises two tools, regardless of the number of operations.

| Call | Result |
| --- | --- |
| `discover({group: "prints", query: "queue"})` | Names, descriptions and read-only hints |
| `discover({operation: "prints.submit"})` | Exact input schema, generated from the existing API route |
| `execute({operation: "catalog.search", input: {query: {q: "spool holder"}}})` | Catalog matches, including project IDs |
| `execute({operation: "prints.queue"})` | Operator queue and revision |

Operation input uses `params` for IDs in the route, `query` for filters and
pagination, and `body` for write parameters. Results contain `status` and `data`,
or an MCP tool error with the HTTP failure status. If a revision is stale,
re-read the state and review the change before retrying. Use the same
`submissionKey` on retries where the schema accepts one.

To queue work, find the project with `catalog.search`, get named options via
`prints.options`, then call `prints.submit` (or `prints.submit_fulfillment`
when the operator needs to pick files). The operator reviews pending requests
via `prints.work` and approves with `prints.transition`. Approval assigns
the sole printer marked available for jobs, if there is exactly one. MCP changes the
application queue; it does not send jobs or commands to the printer.
`prints.transition` also lets the owner of a requested, queued or failed
print cancel it, including operators canceling their own prints. It cannot
cancel someone else's print. Pass the current queue revision when available.

`prints.submit` accepts `model: {id, printVersion}` for a current catalog
STL or 3MF, or a named option. Arbitrary `selected` files still require
source access. `prints.submit` and `prints.submit_fulfillment` accept optional
`detail` (`operator`, `standard`, `fine`, `ultra`). For `modelColors`,
use only zero-based slots from the exact version's preview;
do not guess a slot from a thumbnail or assume it is an AMS tray number.
Supply `assetId`, `versionId`, `slot`, and either `kind: "swatch"` with
`swatchId` and `swatchVersion` from `prints.settings`, `kind: "original"`, or `kind: "custom"`
with `hex: "#RRGGBB"` for a special request. The same choices must be
included on retries. `prints.get` returns the saved mappings in
`selected[].colors` when source access is allowed. Request-only users see
`requestedColors` without source paths or internal part names.
`prints.preparation` lets operators review assigned, approved jobs, including
current matching AMS slots and suggested slicing settings. It has no printer
side effects. Fixed-angle color masks, geometry and the confirmed 3MF download
are browser-only and outside the JSON adapter.

For parametric designs, `prints.customizers` lists the current revision,
parameter fields and presets. Operators also see a `sourceRevision` that
changes with the input inventory, separate from rule edits. Use the full
`revision` for writes. Operators also see disabled generators and
can use `prints.configure_customizer` to save one generator's name, enabled
state, exposed keys and presets against that revision. Optional `guidance`
is a list of `{key, unit?, hint?}` for distinct exposed fields; only numbers
accept units. These strings appear on the corresponding fields in the list.
One preset may set `recommended: true` to preselect it in the browser.
Pass that preset's `values` to generate it; recommendations do not change
the source defaults. Configuration replaces the whole rule. Re-read the list
after saving. `prints.generate` takes `projectId` in `params` and
`{generatorId, revision, values}` in `body`. Values must be typed scalars;
omitted fields take their defaults. It returns a short-lived account-bound
`id`, `dimensions` in mm and `expiresAt`. No print is submitted by rendering.

Use the returned ID as `previewId` in `prints.submit` with a `submissionKey`
instead of `model`, `selected` or `optionId`. Optional single-color overrides
use that same ID for both `assetId` and `versionId`, with `slot: 0` and either
`swatch` or `custom`. A changed design or expired preview requires a new
review; an identical retry of a committed submission still returns its receipt.
`prints.get` includes `customization.name` and `customization.values`. Preview
masks, mesh and STL downloads remain browser-only.

To create a working folder, call `workspace.get`, then `workspace.enable`
with the returned revision. The workspace must be enabled in the deployment.
Exclude the reserved root `project.json` manifest from workspace sources.
Nested files such as `docs/project.json` are editable.
Keep `layout` at its `tree` default and optionally include `sources` from
`catalog.get` as `{assetId, versionId}` pairs. Use `workspace.copy_files`
to add missing files, `workspace.copy` for one version or `workspace.upload`
for a separate STL/3MF draft. Nothing polls the working folder. Use
`workspace.refresh` with `folderId` and `expectedRevision` to review changes.
Pass these plus the returned `reviewId` and selected file `names` to
`workspace.save`. Check removals explicitly. Read `workspace.edits` and use
the snapshot ID and fresh revision with `workspace.publish` or `workspace.discard`.
Publication replaces the current file list, preserving previous bytes and
pinned requests. Confirm before `workspace.reset` or `workspace.disconnect`:
the old folder and drafts remain but the old path is no longer connected.
For an import, use `imports.check` and `imports.submit`
for a supported URL, or `imports.create_local` for local files. Use the
intake, plan and publish operations to move reviewed files into the catalog.
For MCP uploads, pass canonical padded base64 (up to 4 MiB decoded) in
`input.base64` and the remaining upload inputs in `input.query`. Use the
web app for larger files or binary downloads.

Operators can read `catalog.sources` for linked URLs and the latest preview.
`catalog.preview_source` takes a project ID and `body.url` to preview a
manual link alongside local evidence. Use `catalog.apply_sources` only for
explicitly approved candidate IDs. This does not replace the display URL.

Accounts, provider credentials, AI calls that send project data externally,
and deployment/storage administration are not exposed through MCP.

## Keeping the API and MCP aligned

The API test suite checks Fastify's registered routes against the MCP registry
and a list of deliberate API-only exceptions. It also checks access guards
and the input schemas returned by `discover`. Run the check locally after
building shared packages with `npm exec -w @print-pantry/api -- vitest run src/mcp-contract.test.ts`.
When changing either interface, also review response semantics, permissions
inside handlers and side effects; route metadata cannot verify those.
