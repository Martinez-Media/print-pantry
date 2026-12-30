type OperationMethod = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';

type Operation = {
  name: string;
  description: string;
  method: OperationMethod;
  path: string;
  operator: boolean;
  readOnly: boolean;
  upload: boolean;
};

function operation(name: string, description: string, method: OperationMethod, path: string,
  { operator = false, readOnly = method === 'GET', upload = false } = {}): Operation {
  return { name, description, method, path, operator, readOnly, upload };
}

const operator = { operator: true };
const check = { readOnly: true };
const project = '/catalog/projects/:id';
const workspace = `${project}/workspace`;
const edits = `${project}/edits`;
const options = '/projects/:projectId/print-options';
const intake = '/imports/:id';
const legacy = '/library/imports/:id';
const review = '/library/reviews/:id';

export const mcpOperations = [
  operation('catalog.search', 'Search the managed catalog by words, category or file type.', 'GET', '/catalog/projects'),
  operation('catalog.get', 'Get project details and visible files.', 'GET', project),
  operation('catalog.update', 'Update project metadata with its current metadata version.', 'PATCH', project, operator),
  operation('catalog.sources', 'List linked URLs and the latest source discovery preview for a project.', 'GET', '/catalog/projects/:projectId/source-discovery', operator),
  operation('catalog.preview_source', 'Preview a supplied model URL alongside discovered sources. Review before applying.', 'POST', '/catalog/projects/:projectId/source-discovery/manual', operator),
  operation('catalog.discover_sources', 'Create a source discovery preview.', 'POST', '/catalog/projects/:projectId/source-discovery', operator),
  operation('catalog.get_source_preview', 'Read candidate source files in a preview.', 'GET', '/catalog/projects/:projectId/source-discovery/:previewId', operator),
  operation('catalog.apply_sources', 'Associate reviewed source candidates with a project.', 'POST', '/catalog/projects/:projectId/source-discovery/:previewId/apply', operator),
  operation('catalog.list_reviews', 'List library review sessions.', 'GET', '/library/reviews', operator),
  operation('catalog.get_review', 'Get a library review and its proposals.', 'GET', review, operator),
  operation('catalog.create_review', 'Create a deterministic library review for selected projects.', 'POST', '/library/reviews', operator),
  operation('catalog.decide_review', 'Apply, dismiss or undo a library review proposal.', 'POST', `${review}/decision`, operator),
  operation('prints.options', 'List named print options and their versions for a project.', 'GET', options),
  operation('prints.customizers', 'List available parametric models, parameters, presets and revision.', 'GET', '/projects/:projectId/customizers'),
  operation('prints.configure_customizer', 'Enable an OpenSCAD design with editable fields, optional units and hints, and at most one recommended preset.', 'PUT', '/projects/:projectId/customizers', operator),
  operation('prints.generate', 'Generate a temporary private preview and dimensions for an approved design. Use its id as previewId in prints.submit.', 'POST', '/projects/:projectId/customizers/preview'),
  operation('prints.settings', 'Read available print materials, colors and settings.', 'GET', '/print-settings'),
  operation('prints.create_option', 'Create a named print option from catalog file versions.', 'POST', options, operator),
  operation('prints.update_option', 'Update a named print option.', 'PUT', `${options}/:id`, operator),
  operation('prints.submit', 'Request a model, previewId with submissionKey, named set or trusted files. Optional detail and modelColors use the reviewed version and zero-based slots. Reuse submissionKey only for identical retries.', 'POST', '/requests'),
  operation('prints.preparation', 'Review printer, slicing defaults and current matching spools for an approved print. No printer commands.', 'GET', '/requests/:id/preparation', operator),
  operation('prints.list', 'List visible active requests or paginated history.', 'GET', '/requests'),
  operation('prints.mine', 'List the signed-in requester’s active requests, history and pending submissions.', 'GET', '/requests/mine'),
  operation('prints.get', 'Read a request, its selections and status history.', 'GET', '/requests/:id'),
  operation('prints.queue', 'Read the operator print queue and its current revision.', 'GET', '/requests/queue', operator),
  operation('prints.work', 'Read operator work, including requests awaiting approval.', 'GET', '/requests/work', operator),
  operation('prints.transition', 'Cancel your own requested, queued or failed print. Operators can also approve, assign and track prints. No printer commands.', 'PATCH', '/requests/:id'),
  operation('prints.reorder', 'Reorder all queued requests using the current queue revision.', 'PUT', '/requests/queue', operator),
  operation('prints.select_next', 'Select the next queued request using the current queue revision.', 'POST', '/requests/queue/next', operator),
  operation('prints.fulfillments', 'List visible print submissions awaiting fulfillment.', 'GET', '/fulfillments'),
  operation('prints.submit_fulfillment', 'Submit a print when files still need to be selected.', 'POST', '/fulfillments'),
  operation('prints.receipt', 'Read the receipt for a print submission.', 'GET', '/fulfillments/:id/receipt'),
  operation('prints.withdraw_fulfillment', 'Withdraw a pending print submission.', 'POST', '/fulfillments/:id/withdraw'),
  operation('prints.decide_fulfillment', 'Confirm or decide a submitted print fulfillment.', 'POST', '/fulfillments/:id', operator),
  operation('prints.printer_status', 'Read observed printer and filament state without sending printer commands.', 'GET', '/printer-status', operator),
  operation('workspace.get', 'Read a project working folder and its revision.', 'GET', workspace, operator),
  operation('workspace.enable', 'Create a working folder preserving project paths by default. Optionally copy selected project file versions.', 'POST', `${workspace}/enable`, operator),
  operation('workspace.copy', 'Copy an exact catalog file version into the working folder.', 'POST', `${workspace}/copy`, operator),
  operation('workspace.copy_files', 'Copy missing project files without replacing existing working files.', 'POST', `${workspace}/copy-files`, operator),
  operation('workspace.reset', 'After confirmation, start a new working folder. Old files and drafts remain.', 'POST', `${workspace}/reset`, operator),
  operation('workspace.refresh', 'Compare working files on demand. Returns changes and reviewId without saving a draft.', 'POST', `${workspace}/refresh`, operator),
  operation('workspace.save', 'Save selected file names from the current review as a private project snapshot, including explicitly selected removals.', 'POST', `${workspace}/save`, operator),
  operation('workspace.disconnect', 'Disconnect the project working folder without replacing catalog originals.', 'POST', `${workspace}/disconnect`, operator),
  operation('workspace.edits', 'List project drafts, published variants and available revision.', 'GET', edits, operator),
  operation('workspace.upload', 'Upload a base64 draft (up to 4 MiB decoded) using its edit revision.', 'POST', edits, { ...operator, upload: true }),
  operation('workspace.publish', 'Publish a reviewed snapshot as the current project tree, or a single upload as a separate variant.', 'POST', `${edits}/:editId/publish`, operator),
  operation('workspace.discard', 'Discard a private draft.', 'POST', `${edits}/:editId/discard`, operator),
  operation('imports.check', 'Check a supported model URL for duplicates and pending imports.', 'POST', '/imports/check', check),
  operation('imports.title', 'Look up the public title of a supported model URL.', 'POST', '/imports/title', check),
  operation('imports.list', 'List visible import submissions, paginated.', 'GET', '/imports'),
  operation('imports.get', 'Read an import request and its revision.', 'GET', intake),
  operation('imports.submit', 'Submit a supported model URL to save or print. Reuse the submission key on retries.', 'POST', '/imports'),
  operation('imports.create_local', 'Start intake for a local set of files.', 'POST', '/imports/local', operator),
  operation('imports.decide', 'Record an import decision, such as approving intake or linking an existing project.', 'PATCH', intake, operator),
  operation('imports.intake', 'Get staged files, organization plan and revision.', 'GET', `${intake}/intake`, operator),
  operation('imports.prepare', 'Prepare intake storage for an approved import.', 'POST', `${intake}/prepare`, operator),
  operation('imports.upload', 'Upload a base64 intake original (up to 4 MiB decoded).', 'POST', `${intake}/files`, { ...operator, upload: true }),
  operation('imports.remove_file', 'Remove a file from import intake.', 'DELETE', `${intake}/files/:uploadId`, operator),
  operation('imports.plan', 'Set metadata and plan how intake files will be published.', 'POST', `${intake}/plan`, operator),
  operation('imports.publish', 'Publish an approved intake plan to the managed catalog.', 'POST', `${intake}/publish`, operator),
  operation('imports.legacy_list', 'List guided legacy-library import sessions.', 'GET', '/library/imports', operator),
  operation('imports.legacy_get', 'Read a guided legacy import session and its discovery evidence.', 'GET', legacy, operator),
  operation('imports.legacy_progress', 'Read progress of a guided legacy import.', 'GET', `${legacy}/progress`, operator),
  operation('imports.legacy_reconciliation', 'Read reconciliation evidence for a guided legacy import.', 'GET', `${legacy}/reconciliation`, operator),
  operation('imports.legacy_create', 'Start discovery for a configured legacy library folder.', 'POST', '/library/imports', operator),
  operation('imports.legacy_select', 'Select discovered folders and a layout for a legacy import.', 'POST', `${legacy}/selection`, operator),
  operation('imports.legacy_plan', 'Generate a plan for a guided legacy import.', 'POST', `${legacy}/plan`, operator),
  operation('imports.legacy_edit', 'Edit a planned legacy project and review file matches.', 'POST', `${legacy}/edit`, operator),
  operation('imports.legacy_organize', 'Organize reviewed copies according to the legacy import plan.', 'POST', `${legacy}/organize`, operator),
  operation('imports.legacy_publish', 'Publish a reviewed legacy import to the managed catalog.', 'POST', `${legacy}/publish`, operator),
  operation('imports.legacy_rollback', 'Roll back a guided legacy import through the application’s recovery workflow.', 'POST', `${legacy}/rollback`, operator),
];
