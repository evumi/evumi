# MCP with browser OAuth

Evumi exposes a Streamable HTTP endpoint with read-only analytics and separately authorized notification management at `https://YOUR_EVUMI_HOST/api/mcp`. Add that URL to an OAuth-capable MCP client. Sign in through the browser, review the client and callback address, choose the permitted sites, and approve. No manually copied token is required.

The implementation separates transport modules from query services and uses Better Auth's pinned MCP/OAuth provider with the official MCP SDK. OAuth uses authorization code + PKCE S256, dynamic public-client registration, one-hour opaque access tokens, optional rotating refresh tokens (30 days), signed authorization parameters and explicit consent. Tokens are hashed by the provider. Discovery is available at:

- `/.well-known/oauth-protected-resource/api/mcp`
- `/.well-known/oauth-authorization-server/api/auth`

Reports have separate tools per card: `query_overview`, named rankings, goals/properties, detail tables, current visitors, realtime overview/activity, and SEO overview/rankings. Refresh discovery after upgrading: `query_report`, `query_realtime` and `query_seo` are replaced. The legacy HTTP report routes remain compatibility adapters. Queries use the existing authorized report service and bounded date ranges/row counts. Arbitrary SQL, analytics writes, account credentials and Google tokens are not exposed. Notification mutations require separate scopes and team grants.

A grant belongs to the signed-in user and OAuth client, with explicitly selected site IDs. Each tool rechecks current membership and site access. Removing access takes effect immediately. In site settings → MCP, revoke a connected application to invalidate its grant, access tokens, refresh tokens and remembered consent. Revocation applies to that application across the user's selected sites.

`MCP_ALLOWED_ORIGINS` is an optional comma-separated allowlist for browser-based MCP clients (HTTPS origins or localhost HTTP). Desktop clients without an Origin are accepted. The MCP endpoint uses Bearer authorization and no credentialed cross-origin cookies. Consent and connection-management endpoints require the Evumi session and exact app Origin. Public OAuth token/registration endpoints do not permit foreign-origin session cookies.

The local tests exercise both in-process requests and real HTTP on the pinned Bun runtime. They verify discovery, login continuation, selected-site consent, PKCE rejection, initialize/tools calls, refresh, revocation, missing grants, live membership loss and CORS. Connecting a specific external desktop client is a separate acceptance step; automated protocol tests do not claim every client's interoperability.

## Report coverage and filters

Resolve the site ID and reporting timezone with `list_sites` first. All tools check both the OAuth-selected sites and current membership before accessing data.

- `query_overview` reads metrics/trend only; `query_metrics` reads totals and history coverage without calculating a trend or all-time event bounds. Use `query_metrics` for metric-only comparisons.
- `query_sources`, `query_channels`, the five `query_utm_*` tools, `query_pages`, `query_entry_pages`, `query_exit_pages`, `query_hostnames`, `query_countries`, `query_regions`, `query_cities`, `query_browsers`, `query_operating_systems`, `query_devices`, and `query_events` each read one ranking.
- `query_goals`, `list_report_properties`, and `query_property_values` read conversions, property keys, and values for a literal `property` key respectively. `list_goals` returns saved goal definitions.
- `query_pages_details`, `query_events_details`, `query_sessions_details`, `query_session_timeline`, `query_explore`, and `query_bots` each read their named resource. `query_ai_crawlers` reads AI crawler requests metered from the site's server-side log (`POST /api/v1/crawls`), kept apart from human metrics.
- `list_segments` returns the saved segments you can apply on a site: shared site segments and your own personal segments, with their filters. Card tools accept `{dimension:"segment",operator:"is",values:[id]}`; Stats tools (`query_analytics`, `compare_analytics`, `list_dimension_values`) accept a top-level `["is","segment",[id]]`. The app expands the segment after checking the site grant and current membership; unknown, deleted or another member's personal segments return an error. In Stats tools the segment's dashboard filters are translated as described in `docs/stats-api.md` (region names vs codes, negative property filters, goals by name), and a segment goal whose name another goal shares returns an error instead of counting both. Segments are read-only over MCP.
- `list_annotations` returns a site's chart annotations, newest first, optionally within `[start, end)` (UTC milliseconds, `limit` up to 1000), with `localTime` in the site timezone, `source` and the creator's name. Annotations are read-only over MCP; they help explain changes in a trend.
- `list_boards` lists the boards visible to the user in the teams of the authorized sites (team boards and the user's personal ones). `get_board` returns one board's default range and widgets, limited to widgets whose site is authorized for the connection (`omittedWidgets` counts the others). Boards store layouts only; neither tool queries analytics.
- `query_funnel` reads saved or temporary funnel results. Resolve definitions through `list_funnels`. Imported aggregates cannot supply funnels or journeys.
- `query_current_visitors` counts five-minute native visitors. `query_realtime_overview` returns only metrics/trend for 5 or 30 minutes (default 30), with observation time and boundaries. Use those boundaries with `query_realtime_activity` and any desired ranking tool (`includeImported: false`).
- `get_seo_status` checks connection status. `query_seo_overview` returns only summary/trend; `query_seo_queries`, `query_seo_pages`, `query_seo_countries`, `query_seo_devices`, `query_seo_search_appearance` each read one ranking. Google must already be connected.

Analytics card queries use UTC epoch milliseconds for inclusive `start` and exclusive `end`, at most 366 days. `interval` accepts minute/hour/day/month with at most 5000 buckets. `includeImported` defaults to true outside realtime; coverage metadata explains exclusions.

Analytics filters use `{ dimension, operator, values }`, up to 12 AND conditions and 20 values per condition. Operators are `is`, `is_not`, `contains`, `does_not_contain`, `is_set`, `is_not_set`. Goal filters require saved IDs and `is`; custom properties use `prop:<key>`. Countries use ISO alpha-2, such as `CN`. Bot reports use their own search/limit/offset and reject analytics filters.

The detail tool name fixes its kind; sorting and pagination use top-level fields. Session timelines require a `sessionId` from session details. Explore requires `journey` with forward/backward direction and at most seven page/event points. Discover the current tool schemas for allowed sort fields.

SEO uses inclusive `YYYY-MM-DD` dates in `America/Los_Angeles`, a maximum span of 500 days, ISO alpha-3 country codes such as `CHN`, and uppercase device names. Its filters use `{ dimension, operator, expression }`; supported operators are equals/notEquals/contains/notContains/includingRegex/excludingRegex (RE2). Search type defaults to web; image/video/news/discover/googleNews are also accepted. All filters retain the site's hostname restriction, including for domain-wide Google properties. Search Console may lag and omit anonymized or lower-volume rows; it is not a raw event export.

Analytics rows are bounded to 100 per page, offset up to 10000; SEO offset up to 25000. Each ranking and activity tool has its own pagination; reuse identical boundaries across cards. Do not add unique counts across pages or date windows. A permission, connection or query error must not be presented as zero.

For working argument examples and geographic interpretation, use the self-contained [integration skill](../skills/evumi-integration/SKILL.md#query-data-with-mcp), also downloadable from site settings.

## Flexible analytical queries

Four additional tools expose the existing Stats v2 engine: `get_analytics_capabilities`,
`list_dimension_values`, `query_analytics` and `compare_analytics`. They share the
same validation, metric compatibility, imports handling and permissions as the
HTTP query implementation. They query only the requested metrics and dimensions.
Each named ranking accepts `sort` / `direction`, and `query_funnel`
accepts a saved ID or temporary validated `definition` without saving it.

Example arguments for `query_analytics`:

```json
{
  "siteId": "SITE_ID", "date_range": "7d",
  "metrics": ["visitors", "bounce_rate", "visit_duration"],
  "dimensions": ["event:page", "visit:browser"],
  "filters": [["is", "visit:country", ["CN"]], ["is", "visit:os", ["Android"]], ["is", "visit:browser", ["WeChat"]]],
  "order_by": [["bounce_rate", "desc"]],
  "pagination": {"limit": 100, "offset": 0}, "include": {"imports": false}
}
```

These tools use Stats v2 tuples, not the card tools' filter objects. Stats date
and timestamp endpoints are inclusive; returned metadata exposes the resolved
half-open range. Defaults are 100 rows, maximum 1,000 rows/page, nine dimensions,
366 days, 1 MiB output, 20 seconds per analytics request, two concurrent queries
per site and eight overall. Follow `meta.pagination.nextOffset`. Source, timezone,
observation time and unavailable metrics accompany the result.

`compare_analytics` uses the same arguments with an optional inclusive
`comparison: [start, end]`. Today compares the same elapsed portion of the prior
day; completed days use calendar boundaries across DST. Bounce-rate deltas are
percentage points; a zero baseline or missing group produces no percentage.
Groups match by dimension tuple, not row position. Each period is limited to
1,000 groups; narrow filters when exceeded. Time dimensions are deliberately
rejected by this tool: query each series with `query_analytics` instead. Results
follow current-period ordering, followed by comparison-only groups.

## Team notifications

Twenty additional tools support complete AI setup and management of Telegram,
Feishu, Bark and Webhook channels, including write-only credentials, rules,
previews, explicit sends and sanitized history. See [Team notifications](notifications.md)
for all scopes, provider fields, examples, recovery and deployment requirements.
Existing OAuth grants remain read-only until the user explicitly grants the
new scopes and team/site/channel access. Web UI setup is optional; AI can create
channels from scratch through MCP. No tracker update is required.

## Protocol versions

The same `/api/mcp` endpoint supports **2026-07-28** and existing 2025 clients. New clients can call `server/discover` and tools directly without `initialize`. Each modern request must include `MCP-Protocol-Version: 2026-07-28`, `Mcp-Method`, and, for `tools/call`, `Mcp-Name` matching the tool name. Its `params._meta` must contain `io.modelcontextprotocol/protocolVersion` and `io.modelcontextprotocol/clientCapabilities`. Completed results use `resultType: "complete"`. No MCP session ID is issued.

The official TypeScript server SDK validates metadata, versions and matching HTTP headers; existing initialization-based clients retain their stateless JSON transport. GET/DELETE session operations are not supported. Subscription streams, background tasks and interactive elicitation are not advertised by this server. Browser clients still require an allowed origin; the CORS allowlist includes the new routing headers.

OAuth and site permissions remain mandatory in both versions. Public sharing is **not** an MCP authorization grant: every tool call checks the approved sites and current membership. Do not treat a publicly visible site as an authorized MCP site.

See the [official 2026-07-28 changelog](https://modelcontextprotocol.io/specification/2026-07-28/changelog).
