# MCP large-catalog discovery specification

## Purpose

Remove the Destination Manager's application-level `REMOTE_TOOL_LIMIT` failure for valid, large MCP catalogs while keeping discovery bounded, searchable, compatible with existing destinations, and safe to refresh. This is an implementation specification; it does not authorize publishing or pushing.

## Current limits and cause

The current implementation in `worker/mcp-client.js` sets `MAX_PAGES = 16`, `MAX_TOOLS = 200`, and `MAX_RESPONSE_BYTES = 1,000,000`. Discovery raises `REMOTE_TOOL_LIMIT` if a complete result contains more than 200 tools or if serialized schemas exceed 64,000 bytes. Registration separately rejects catalogs above 64,000 serialized bytes in `worker/index.js`. The whole catalog is stored in `destinations.tools_json` and duplicated inside `catalog_sources_json`, so many normal tool definitions exceed the limit even when each tool is valid. The MCP client library can paginate automatically, but the application caps it at 16 pages and receives the aggregate in memory.

Cloudflare D1's current documented maximum string/BLOB/table row size is 2,000,000 bytes and its enforced query-result limit is 50 MB. Those are infrastructure ceilings, not safe targets for a single tool or catalog response. References: [D1 limits](https://developers.cloudflare.com/d1/platform/limits/) and [D1 query-result limit](https://developers.cloudflare.com/changelog/post/2026-10-30-query-result-size-limit/).

## Design requirements

1. Fetch `tools/list` one page at a time, following MCP `nextCursor` until completion. Reject invalid or repeated cursors, malformed pages, more than 128 pages, more than 4,096 tools, a serialized individual tool above 900,000 bytes, or a staged catalog above 32,000,000 bytes. Keep the existing 1,000,000-byte response ceiling. Return distinct, stable error codes for page, cursor, tool-count, per-tool schema, and total-catalog limits.
2. Store MCP tools as individual rows under a catalog revision, rather than embedding all MCP schemas in the destination row. Each row keeps the original complete MCP tool definition, a bounded search projection, source/name/operation ID, and revision. Respect D1's 2,000,000-byte row ceiling with the smaller per-tool cap above. Fetch schemas by tool ID when requested or needed for execution; do not truncate schemas or silently drop tools.
3. Keep OpenAPI catalogs and existing legacy destination rows readable. Preserve the existing public operation fields, authentication behavior, mixed OpenAPI/MCP destinations, and execution policy. New list/search responses can paginate summaries and omit schemas by default; expose complete schemas selectively through a search/list option and an exact operation-schema lookup.
4. Stage every MCP refresh under a new revision. Write and validate all pages before switching the active revision. Activate the revision and update catalog metadata/authorization invalidations atomically (or with an equivalent pointer swap). On interruption or validation failure, leave the prior active MCP catalog intact and mark it stale when the request can do so. Clean abandoned staging rows on a later refresh and old revisions only after activation.
5. Compare old and new MCP operations by stable `operation_id` and full tool definition. Retain allowlist entries only for unchanged read-only operations; invalidate removed, changed, or no-longer-read-only entries. Never add allowlist entries as a side effect of discovery. Preserve encrypted credentials exactly; discovery must not rewrite them.
6. Bound each database page and operation-list response below D1's 50 MB result ceiling and normal Worker memory limits. Apply limits to stored rows, SQL batch sizes, result pages, and cursor length. Error messages must identify the limit reached without returning credentials or endpoint secrets.
7. Keep existing API routes and OpenAPI behavior compatible. Add pagination/search parameters or a dedicated operation-schema route/tool without changing existing write authorization or confirmation requirements.

## Required tests

- Simulated catalogs above the former 200-tool and 64,000-byte thresholds, including several `nextCursor` pages; verify every tool is retained and searchable.
- Large but valid per-tool schemas; reject an individual schema over the new cap and a total catalog over its cap with explicit errors, without truncation.
- Missing, malformed, repeated, and excessive cursors/pages; verify bounded termination.
- Failure during page retrieval or staging; verify the active revision and schemas remain the previous valid catalog and no write permission is gained.
- Atomic revision swap, duplicate tool names/IDs, changed/removed annotations, allowlist retention/invalidation, selected complete-schema retrieval, and execution schema validation.
- Regression coverage for legacy destinations, OpenAPI-only, MCP-only, and hybrid destinations, existing credentials, filtering/pagination, refresh status, and write confirmation behavior.
- If already-configured authorized Home Assistant credentials are available, perform discovery/read-only catalog inspection only. Do not execute device-control tools or change Home Assistant state.

## Release boundary

Implement and test locally, update the release version, build the deployment artifact, and report exact limits and results. Do not publish, deploy, push, or commit directly to `main` for this task.
