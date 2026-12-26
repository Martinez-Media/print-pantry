# Print Pantry agent instructions

## Subnavigation

- Use the shared `section-nav` icon and label styling for sibling views. Keep
  destinations visible on small screens and preserve drafts across project tabs.
- Keep visible headings that identify a specific item or clarify a task. When
  navigation already names the page and section, use accessible headings without
  repeating them visually. Label return actions by the context they restore.

## Review API and MCP changes together

- When adding, changing, or removing an API route or shared contract, check
  whether MCP discovery or execution needs an update in
  `apps/api/src/mcp-operations.ts` or `apps/api/src/mcp.ts`.
- When changing MCP, review the corresponding API routes and shared contracts.
  Reuse route schemas, authorization, and business rules rather than duplicating
  them in the adapter.
- Check inputs, responses, errors, permissions, and side effects in both
  directions. Preserve the intentional MCP exclusions in [docs/mcp.md](docs/mcp.md);
  not every API route should become an MCP operation.
- Make any necessary updates in the same change, including documentation and
  focused tests for `discover` and `execute`. If the other side needs no change,
  briefly explain why in the PR or handoff.
- Run `npm exec -w @print-pantry/api -- vitest run src/mcp-contract.test.ts` after building
  the shared packages. Every route must have exactly one MCP mapping or an
  explicit, justified `apiOnly` entry in `apps/api/src/mcp-contract.test.ts`.
  Never expose a route just to make the check pass.
