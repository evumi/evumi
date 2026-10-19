# MCP with browser OAuth

Evumi exposes a read-only Streamable HTTP endpoint at `https://YOUR_EVUMI_HOST/api/mcp`. Add that URL to an OAuth-capable MCP client. Sign in through the browser, review the client and callback address, choose the permitted sites, and approve. No manually copied OpenPanel-style token is required.

The implementation follows the Fluxship module/service split, using Better Auth's pinned MCP/OAuth provider and the official MCP SDK. OAuth uses authorization code + PKCE S256, dynamic public-client registration, one-hour opaque access tokens, optional rotating refresh tokens (30 days), signed authorization parameters and explicit consent. Tokens are hashed by the provider. Discovery is available at:

- `/.well-known/oauth-protected-resource/api/mcp`
- `/.well-known/oauth-authorization-server/api/auth`

Available tools: `list_sites`, `query_report`, `list_goals`, `list_funnels`, `query_funnel`, `query_realtime`, `get_seo_status`, `query_seo`. Queries use the existing authorized report service and bounded date ranges/row counts. Arbitrary SQL, writes, account credentials and Google tokens are not exposed.

A grant belongs to the signed-in user and OAuth client, with explicitly selected site IDs. Each tool rechecks current membership and site access. Removing access takes effect immediately. In site settings → MCP, revoke a connected application to invalidate its grant, access tokens, refresh tokens and remembered consent. Revocation applies to that application across the user's selected sites.

`MCP_ALLOWED_ORIGINS` is an optional comma-separated allowlist for browser-based MCP clients (HTTPS origins or localhost HTTP). Desktop clients without an Origin are accepted. The MCP endpoint uses Bearer authorization and no credentialed cross-origin cookies. Consent and connection-management endpoints require the Evumi session and exact app Origin. Public OAuth token/registration endpoints do not permit foreign-origin session cookies.

The local tests exercise both in-process requests and real HTTP on the pinned Bun runtime. They verify discovery, login continuation, selected-site consent, PKCE rejection, initialize/tools calls, refresh, revocation, missing grants, live membership loss and CORS. Connecting a specific external desktop client is a separate acceptance step; automated protocol tests do not claim every client's interoperability.

## Report coverage and filters

Resolve the site ID and reporting timezone with `list_sites` first. All tools check both the OAuth-selected sites and current membership before accessing data.

- `query_report`: overview/trends, breakdowns, goals, property keys, page/event/session details, session timelines, journeys (`explore`) and retained bot traffic. Use UTC epoch milliseconds for the inclusive `start` and exclusive `end`, at most 366 days. `interval` accepts minute/hour/day/month with at most 5000 buckets. `includeImported` defaults to true; coverage metadata explains exclusions.
- `query_funnel`: saved funnel results, optionally filtered. Resolve definitions through `list_funnels`. Imported aggregates cannot supply funnels or individual journeys.
- `query_realtime`: recent activity, overview and country/source/page breakdowns for 5 or 30 minutes (default 30). `currentVisitors` always uses five minutes. Explicit boundaries and observation time are returned; imports are excluded.
- `get_seo_status`: Search Console connection/property status. `query_seo`: finalized search summary, daily trend and paginated query/page/country/device/search-appearance rows. A site must already be connected to Google.

Analytics filters use `{ dimension, operator, values }`, up to 12 AND conditions and 20 values per condition. Operators are `is`, `is_not`, `contains`, `does_not_contain`, `is_set`, `is_not_set`. Goal filters require saved IDs and `is`; custom properties use `prop:<key>`. Countries use ISO alpha-2, such as `CN`. Bot reports use their own search/limit/offset and reject analytics filters.

Details require `options.kind` (`pages`, `events`, `sessions`, `realtime`); sorting and pagination belong inside `options`. Session timelines require a `sessionId` from session details. Explore requires `journey` with forward/backward direction and at most seven page/event points. Discover the current tool schemas for allowed sort fields.

SEO uses inclusive `YYYY-MM-DD` dates in `America/Los_Angeles`, a maximum span of 500 days, ISO alpha-3 country codes such as `CHN`, and uppercase device names. Its filters use `{ dimension, operator, expression }`; supported operators are equals/notEquals/contains/notContains/includingRegex/excludingRegex (RE2). Search type defaults to web; image/video/news/discover/googleNews are also accepted. All filters retain the site's hostname restriction, including for domain-wide Google properties. Search Console may lag and omit anonymized or lower-volume rows; it is not a raw event export.

Analytics rows are bounded to 100 per page, offset up to 10000; SEO offset up to 25000. Realtime offset applies only to its activity list; use `query_report` with the returned boundaries to paginate its breakdowns. Do not add unique counts across pages or date windows. A permission, connection or query error must not be presented as zero.

For working argument examples and geographic interpretation, use the self-contained [integration skill](../skills/evumi-integration/SKILL.md#query-data-with-mcp), also downloadable from site settings.

## Protocol versions

The same `/api/mcp` endpoint supports **2026-07-28** and existing 2025 clients. New clients can call `server/discover` and tools directly without `initialize`. Each modern request must include `MCP-Protocol-Version: 2026-07-28`, `Mcp-Method`, and, for `tools/call`, `Mcp-Name` matching the tool name. Its `params._meta` must contain `io.modelcontextprotocol/protocolVersion` and `io.modelcontextprotocol/clientCapabilities`. Completed results use `resultType: "complete"`. No MCP session ID is issued.

The official TypeScript server SDK validates metadata, versions and matching HTTP headers; existing initialization-based clients retain their stateless JSON transport. GET/DELETE session operations are not supported. Subscription streams, background tasks and interactive elicitation are not advertised by this read-only analytics server. Browser clients still require an allowed origin; the CORS allowlist includes the new routing headers.

OAuth and site permissions remain mandatory in both versions. Public sharing is **not** an MCP authorization grant: every tool call checks the approved sites and current membership. Do not treat a publicly visible site as an authorized MCP site.

See the [official 2026-07-28 changelog](https://modelcontextprotocol.io/specification/2026-07-28/changelog).
