# Changelog

## [0.4.10] - 2026-12-30

### Fixed
- **Single-writer recovery after an unclean stop** (`EVUMI_HANDOFF=1`):
  - Shutdown no longer waits forever for Redis. Requests and queue clients get a bounded share of `EVUMI_SHUTDOWN_GRACE_MS` (default 8 s), then the database always closes and ownership is released. Previously, losing Redis or DNS first left the record in `draining` until Docker killed the container.
  - A container can recover its own ownership on runtimes that discard the root filesystem on restart (gVisor `runsc`), using a private per-container directory from the host platform (`BERTH_INSTANCE_STATE_DIR` and `BERTH_INSTANCE_ID`). Without one, behaviour on ordinary Docker is unchanged, and a container without proof is still refused.
  - A failed start releases ownership instead of returning it to a version that is already gone, and a resumed owner no longer hands over to a candidate that has died.

### Added
- `scripts/ownership.ts` inspects, backs up and recovers a stranded ownership record offline, with an audit trail. See `docs/single-writer-recovery.md`.
- Ownership logs name the reason an instance cannot start: a missing or foreign identity, a stuck transition, a held lock, a storage or queue failure, or a shutdown timeout.

## [0.4.9] - 2026-12-30

### Changed
- **Faster reports, dashboard and delivery**:
  - Ingest writes events in bulk batches and clears only the cached reports of the sites and time ranges it touched; bot batches clear none.
  - Native events now store their acquisition channel. The sessions list pages before it reads session details, and the crawler report reads its rows once.
  - The server compresses JSON, HTML and static assets with zstd, Brotli or gzip. Streaming, range requests, downloads and `no-transform` responses are left as they are, and web builds ship precompressed assets.
  - The dashboard debounces search and filter requests, keeps the current rows while paging, and redraws the globe with far less work per frame.
- Country, device and channel filters show translated names everywhere and accept either the name or the stored code. UTM values are no longer translated.
- `compose.yml` now defaults `INTAKE_DIAGNOSTICS` to `errors`: successfully enqueued `/api/event` requests no longer write a log line, dropped and rejected ones still do. Set `INTAKE_DIAGNOSTICS=true` to log every request as before.

### Upgrade
- Upgrade both `app` and `analytics` images together; existing `0.4.8` data volumes continue working in place. The app adds indexes to the control database on first start.
- Session rollups rebuild once per team after this upgrade, in the background for large teams. Reports read raw events until the rebuild finishes.
- Align application and `@evumi/tracker` artifacts at `0.4.9`.

## [0.4.8] - 2026-12-16

### Fixed
- **Eliminated HTTP Keep-Alive close races and premature 10 s disconnects across all server entrypoints**:
  - Added `@evumi/shared/http-server` with a unified `120 s` default `idleTimeout` (configurable via `HTTP_IDLE_TIMEOUT_SECONDS` in Bun's valid `1–255 s` range, validated before listeners or storage open) across `scripts/berth-gateway.ts`, `apps/server/src/app.ts`, `apps/analytics/src/index.ts` (which previously fell back to Bun's 10 s default in single-node mode), `packages/shared/src/handoff.ts`, and `packages/shared/src/lease.ts`.
  - Hardened internal HTTP forwarding in `origin-gateway.ts`, `berth-gateway.ts`, `handoff.ts`, and `lease.ts`: disabled automatic `fetch()` response decompression (`decompress: false`) so compressed upstream payloads are never corrupted with mismatched `Content-Encoding`/`Content-Length` headers, stripped only fixed RFC 9110 hop-by-hop headers (never honoring untrusted `Connection` header targets that could strip security headers), retried bodyless `GET`/`HEAD` once on keep-alive socket resets (`ECONNRESET`/`EPIPE`/`ConnectionClosed`), and kept `POST` requests non-replayed with clean `503 Unavailable` responses.
  - Hardened `apps/server/src/services/analytics.ts` (`ANALYTICS_URL` client): expanded `readRoutes` to include all remaining read-only report/metadata endpoints (`/web-vitals`, `/web-vitals/breakdown`, `/errors`, `/errors/issue`, `/bots/crawls`, `/lifecycle/cold-stats`, `/imports/{check,list,report}`, `/ce-imports/{configuration,list}`), handled wrapped `error.cause.code` socket resets, disabled pooled keep-alive reuse (`keepalive: false`, `connection: close`) on unretried mutations/probes, and mapped mid-body stream/parse resets cleanly to `503`.

### Upgrade
- Upgrade both `app` and `analytics` images together; no schema changes and existing `0.4.7` data volumes continue working in place.
- Align application and `@evumi/tracker` artifacts at `0.4.8`.

## [0.4.7] - 2026-12-15

### Changed
- **End-to-end runtime acceleration across DuckDB analytics, HTTP routing, and event ingestion**:
  - **Incremental session rollups (`${db}.rollup`)**: Added a derived `rollup` schema (`session_facts`, `session_hour_splits`, `meta`) outside `main` (transparent to native online migration and preserved across cold Parquet archiving) with exact watermark verification (`session_count`, `max_last_at`, `event_count`, `max_received_at`), incremental in-transaction updates during `ingestMany` (including attached payment webhooks), exact range-boundary slicing, multi-hour/multi-visitor/DST parity, and non-blocking background materialization for large/cold/S3 teams.
  - **DuckDB multi-threading, bounded concurrent read pool & cold-tier partition pruning**: Raised default DuckDB threads from `1` to `min(4, availableParallelism())` (leaving `DUCKDB_THREADS` auto-sized in `compose.yml`), added a bounded read-only connection pool on the same `DuckDBInstance` under RW-lock serialization with isolated `totalsCache` cancellation handling, and implemented per-query cold Parquet pruning by `[minTs, maxTs]`, `sites_json`, tombstones, and per-file `parquet_schema` cohorts so homogeneous partitions skip `union_by_name=true` without breaking schema evolution.
  - **Report & funnel query rewrites**: Added demand-driven sibling breakdown coalescing in `overviewCard` (guarded against overlapping published imports), moved `page` engagement metrics after `LIMIT` with a two-stage top-N `fastPageBreakdown` path (validated against orphaned sessions), eliminated duplicate `count(DISTINCT session_id)` passes while preserving exact mixed scroll+traffic goal visit counts, and added Step-0 SQL pushdown with DuckDB-computed coverage/watermark and low-allocation `reader.getRows()` mapping for funnels.
  - **Elysia AOT & ingest hot-path optimizations**: Enabled Elysia AOT compilation across server and analytics modules with `systemRouter: false` (preserving `onRequest` CORS preflight, security headers, and `ParseError` unwrapping), added WHATWG-parity `fastPathname()` path extraction, single-chunk UTF-8 decoding (`ignoreBOM: true`) while preserving strict streaming byte bounds, single-pass referrer parsing, and a per-process randomly-seeded 128-bit digest LRU cache for User-Agent dimension parsing (retaining zero raw UA strings).

### Upgrade
- Upgrade both `app` and `analytics` images together; existing `0.4.6` data volumes continue working in place with zero `main` schema changes (the derived `${db}.rollup` schema builds lazily and incrementally on teams with 2,000+ sessions).
- Align application and `@evumi/tracker` artifacts at `0.4.7`.

## [0.4.6] - 2026-12-14

### Changed
- **Redesigned Errors page (`/$domain/errors`) with Sentry-inspired issue workflow and `@pierre/diffs` + `@pierre/highlights`**:
  - Replaced the previous cramped error table (where long messages overflowed across adjacent columns) with an asymmetric overview card pairing stacked headline metrics with a shared `@tanstack/charts` `VolumeChart`, underline origin filter tabs, inline search/release controls (plus a mobile sort selector), and a strictly bounded issue stream showing severity dots, error type + culprit location, truncated message, short fingerprint ID, handled/unhandled state, mini area sparkline, tabular counts, and relative/exact timestamps.
  - Upgraded issue inspection from a narrow modal to a full two-column workspace synced to the `?issue=<fingerprint>` URL search param, featuring an occurrence stepper, clickable filterable Sentry tag pills, structured call-stack frames alongside `@pierre/diffs` `<File>` and `<MultiFileDiff>` powered by `@pierre/highlights` (with `canUseWASM()` preloading, `shiki-js` / `<pre>` fallback, and theme sync), and a sidebar with frequency trends and issue-relative tag distribution bars.
  - Extended `/reports/errors` and `/reports/errors/issue` responses with backwards-compatible optional `source`, `pathname`, `culprit` (first stack frame via DuckDB `split_part`), and per-occurrence `recent[].frames` while keeping `ev AS MATERIALIZED` free of `message` and `stack`.
- **Redesigned Web Vitals page (`/$domain/vitals`)**:
  - Replaced the 5-column top bar and blank sparse-sample chart with an asymmetric split hero card: left-rail Real Experience Score radial ring, Core Web Vitals status, and 5 calm metric rows; right-stage focused p75 header, single experience distribution bar (gated by `minSamples`), and either `TrendChart` with good/poor threshold reference lines or the shared `VolumeChart` showing samples collected per period when no bucket reaches `minSamples`.
  - Added semantic Web Vitals graphic tokens (`--vital-good`, `--vital-needs`, `--vital-poor`) and WCAG AA accessible text tokens (`--vital-*-text`) in `@evumi/ui` theme CSS, and cleaned up the breakdown ranking table.

### Upgrade
- Upgrade both `app` and `analytics` images together so `app` receives the optional `source`, `pathname`, `culprit`, and per-occurrence `frames` fields from `analytics`; no schema changes and existing `0.4.5` data volumes continue working in place.
- Align application and `@evumi/tracker` artifacts at `0.4.6`.

## [0.4.5] - 2026-12-14

### Changed
- **Zero-unmount site layout routes (`/$domain` and `/share/$publicSiteId`)**: Converted site report and settings routes from sibling `_` routes into shared parent layout routes so switching between `Overview`, `Pages`, `Events`, `Sessions`, `Web Vitals`, `Errors`, `Retention`, `Bots`, `SEO`, `Realtime`, and `Settings` on the same site keeps `<SiteScreen>`, `<AppFrame>`, `<CurrentVisitors>`, and `<PublicReportCache>` mounted (eliminating full-tree teardown, redundant `/reports/current-visitors` calls, and public cache wipes on every `Overview ↔ View` transition while preserving static `/$teamSlug/{sites,boards,rollup}` route precedence and 12-char named share links).
- **Eliminated `Web Vitals` 3-stage waterfall and warm cache misses**: Launched `/reports/web-vitals` (current), `/reports/web-vitals` (comparison), and `/reports/web-vitals/pages` (initial breakdown) in parallel at `t=0` instead of gating `<VitalsBreakdown>` behind the summary response, and added isolated cross-cutoff `placeholderData` (and matching behavior in `ErrorsPage`) so refreshes never flash full-page skeletons or leak across sites/filters/date windows.
- **Shared site-level report clock and lightweight report chunk preloading**: Lifted one cutoff clock (`reportNow`) into `SitePage` and passed it across `Analytics`, `DetailPage`, `WebVitalsPage`, `ErrorsPage`, `RetentionPage`, and `BotPage` so warm switches within `staleTime` (`15 s`, or `5 s` for `realtime`) hit TanStack Query cache with zero redundant backend fan-out while still advancing cleanly on manual refresh, focus/reconnect resume, auto-refresh intervals, period/site changes, or stale switches. Idle-preloaded visible `pages`/`vitals`/`errors` chunks and menu-preloaded visible lightweight report chunks (`pages`/`vitals`/`errors`/`retention`/`seo`/`bots`) while keeping heavy `realtime` and `settings` chunks item-hover-only.

### Upgrade
- App and analytics images can be upgraded together with zero schema changes; existing `0.4.4` data volumes continue working in place.
- Align application and `@evumi/tracker` artifacts at `0.4.5`.

## [0.4.4] - 2026-12-14

### Added
- **Data-attribute activation for hosted Web Vitals and JS errors**: Hosted tracker scripts (`/js/script.js` and capture variants) now include the built-in Web Vitals and JavaScript error add-ons gated by `data-web-vitals` and `data-js-errors` attributes (`data-*="false"` disables explicitly), so sites can toggle either capability without changing the `<script src>` filename. Legacy `.web-vitals.` and `.js-errors.` filenames (including reverse-proxied URLs) remain fully supported with ES2017-safe `try ... finally` flag cleanup and a bounded in-memory script response cache.
- **Unified `webVitals` option in `@evumi/tracker`**: `createTracker()` and `createElectronTracker()` now accept `webVitals?: boolean | WebVitalsOptions`, automatically reusing `routePatterns` (and Electron hash route normalization) and cleaning up previous core-owned observers on repeated/HMR initialization; `@evumi/tracker/vitals` remains exported for manual lifecycle control.

### Changed
- **Instant public share Overview loading & clean share URLs**: 6-character public site share routes (`/share/<id>`) now render `SiteScreen` directly without issuing a blocking `/api/share-links/<id>` 404 probe (eliminating ~330–470 ms RTT stalls on initial load and every switch back to Overview while keeping 12-character named share links intact). Enabled compact search middleware on `/share/$publicSiteId` and stored `embed` as a boolean in `SiteSearch` so `?embed=true` never triggers SSR 307 canonicalization redirects to `?embed=%22true%22` that would break cross-origin iframe embeds.
- **Unified installation guides**: Site settings → Installation now emits `data-web-vitals` / `data-js-errors` on the HTML/Plausible `<script>` tag and merges `webVitals: true` and `errors: { auto: true }` into a single copy-pasteable `createTracker` / `createElectronTracker` block without duplicating `analytics` or `routePatterns`.

### Upgrade
- App and analytics images can be upgraded together with zero schema changes; existing `0.4.3` data volumes continue working in place.
- Align application and `@evumi/tracker` artifacts at `0.4.4`.

## [0.4.3] - 2026-12-14

### Changed
- **Zero-throttle report view switching (`preloadableLazy` + idle preloading)**: Replaced bare `React.lazy` wrappers across site report and settings views with `preloadableLazy` (rendering preloaded views synchronously without triggering React 19's ~300–400 ms Suspense fallback throttle, locking per-instance element identity across concurrent transitions, and safely resetting after failed loads) and added `requestIdleCallback` warming for the shared `DetailPage` and `/$view` route chunks after `Overview` mounts.
- **Hero Overview priority dispatch & DuckDB read scheduling**: Extracted `OverviewHeroSection` as the first child of `Analytics` so React dispatches `/reports/overview` (#1) and `/reports/metrics` (#2) ahead of below-the-fold breakdown cards, and added a dedicated `priority` read lane in `AnalyticsStore` (`light` → `priority` → `read` with `250 ms` virtual-deadline aging) so hero overview queries jump ahead of queued breakdown cards and warm `totalsCache` before breakdowns run, without starving writes, background tasks, or breakdowns.

### Upgrade
- App and analytics images can be upgraded together with zero schema changes; existing `0.4.2` data volumes continue working in place.
- Align application and `@evumi/tracker` artifacts at `0.4.3`.

## [0.4.2] - 2026-12-13

### Added
- **End-to-end query timing diagnostics (`Server-Timing`)**: `apps/analytics` now measures queue wait (`duckdb-wait`) and execution (`duckdb`) times via `AsyncLocalStorage` (detached from background maintenance jobs), and `apps/server` allowlists and forwards `Server-Timing: analytics;dur=..., duckdb-wait;dur=..., duckdb;dur=...` on report, retention, rollup, and summary endpoints.
- **Batched multi-site analytics endpoints**: Added internal `POST /summaries` (`AnalyticsStore.batchSummaries`) and `POST /team-rollup` (`AnalyticsStore.teamRollup`) routes that execute up to 50 native sites in a single DuckDB scan while preserving per-site partial-failure isolation (`partial: true`) across native and imported sites.
- **Expanded documentation and embedded benchmark report**: Added `/docs/guides/performance` (with embedded 2× Retina v0.4 benchmark visual `/images/benchmarks-v0.4.png`, Before/After metrics, deployment profile tuning table, and hot/cold Parquet tiering reference) and `/docs/guides/imports` (Plausible, Umami, GA4, CE, `source_coverage`, and exports), and updated `index`, `queries`, `deployment`, and `notifications` guides for v0.3–v0.4 features.

### Changed
- **Page-switching responsiveness & zero-jank UI**:
  - Replaced 29-step millisecond binary searches and per-call `Intl.DateTimeFormat` allocations in `apps/web/src/lib/report-range.ts` and `annotations.ts` with cached formatters and an O(1) `zoneOffset` fast path (falling back to exact day-bounded search within ±6 h of DST transitions to preserve v0.4.1 repeated/skipped wall-time behavior across all IANA zones), eliminating 250–346 ms main-thread long tasks and URL-transition delays during route switches.
  - Replaced per-dot `d3.geoOrthographic()` calls inside `GlobeMap`'s 60 fps animation loop with direct 3D orthographic projection over precomputed unit vectors and 8-band alpha batching (pausing when `document.hidden`), eliminating 50–156 ms frame freezes on `/realtime`.
  - Parallelized deterministic overview comparison requests (`/reports/metrics` / `/reports/overview`) at `t=0` alongside primary overview queries, isolated `useIsFetching` into `<AnalyticsRefreshButton>` to eliminate cascading full-tree re-renders, enabled `defaultPreload: "intent"`, added report-view chunk preloading, seeded signed-in site switches from cached workspace state while revalidating access/2FA safely, kept instant `directTeam` rendering with background slug/membership revalidation, switched `DetailPage` to retain previous snapshots with `onReportResume`, and converted `/docs` navigation and internal Markdown guide links to client-side SPA links.
- **DuckDB & SQLite report query speedups**:
  - Fused native-only `overviewCard` totals and time series into a single DuckDB scan (`nativeFusedOverview`) that also populates `totalsCache` for parallel breakdown cards.
  - Added bounded per-team `siteFacts` LRU caching (`firstAllAt`, `lastAllAt`, `firstNativeAt`, `lastNativeAt`, `hasRevenue`) updated post-`COMMIT` from committed receipts only, skipping revenue CTEs and extra page-revenue scans on non-revenue sites and using `readScope(db, q.start)` across `overviewCard`/`overview`/`teamRollup` so hot ranges bypass cold Parquet partitions and share `totalsCache`.
  - Omitted `import_native_precedence` anti-joins when no published import overlaps the query window, short-circuited empty `goals([])` before DuckDB locking, eliminated empty-search `contains()` scans and O(N×M) trend lookup in `details()`, fused `db.reportSite()` into a single SQLite query, and cached `Intl.DateTimeFormat` in `statsDate()`.

### Upgrade
- Upgrade **both** `app` and `analytics` images together so `app` can call the batched `/summaries` and `/team-rollup` endpoints on `analytics`. No control-plane SQLite or DuckDB schema changes; existing `0.4.1` data volumes continue working in place.
- Align application and `@evumi/tracker` artifacts at `0.4.2`.

## [0.4.1] - 2026-12-13

### Added
- **Consumer-side FIFO batch coalescing**: `apps/analytics` now coalesces contiguous same-team FIFO batches into larger DuckDB transactions (up to 16,384–32,768 events/tx via atomic `evumiPeekCoalesceV1` and idempotent `evumiCommitHeadsV1`), with automatic head-only fallback for poison successors or coalesced memory-limit errors.
- **Native `DuckDBAppender` vectorized writes & single-writer hot caches**: Replaced `JSON.stringify` + `from_json` + `unnest` ingestion with `@duckdb/node-api` `DuckDBAppender` fast paths and bounded per-team hot caches (`ReceiptDedupCache` time-sliced Exact/Bloom filter, `ActiveSessionCache` 30-minute LRU with midnight-rotated `visitor_id` origin index, and `CoverageCache`), plus batched payment-origin and multi-session attribution repair SQL.
- **Hot `.duckdb` + Cold Daily Sorted Zstd Parquet tiering**: Added opt-in cold archival (`DUCKDB_COLD_ARCHIVE_DAYS`, `/lifecycle/archive-cold`, `/lifecycle/compact-cold`, `/lifecycle/cold-stats`) exporting completed UTC days sorted by `(site_id, received_at)` to Zstd Parquet (~6 B/event), schema-evolution-safe `${db}.tiered` union views with O(1) hot-only bypass for recent queries, O(1) retention partition dropping with straddling-session protection, RowGroup `min/max`-pruned site deletion with background compaction, S3 object stat/delete support, and `docs/rfc-hot-cold-parquet-tiering.md`.
- **High-traffic deployment profile & scale benchmark**: Added `compose.high-traffic.yml` (separated from `compose.1c1g.yml`), configurable intake/queue/cache tuning (`INGEST_MAX_RECEIVING`, `INGEST_BATCH_MAX_*`, `INGEST_COALESCE_*`, `INGEST_DEDUP_CACHE_MB`, `INGEST_SESSION_CACHE_MAX`, `DUCKDB_CHECKPOINT_THRESHOLD`), and `bun run scripts/benchmark.ts scale` for 1M / 10M / high-traffic Redis benchmarks.

### Changed
- Human team queues default to `INGEST_BATCH_MAX_EVENTS=128`, `removeOnComplete: true` (`INGEST_REMOVE_COMPLETED` override), zero-allocation UTF-8/escape-aware `estimateEventBytes()`, reduced `appendAcrossQueues` Redis round trips, and multi-team worker discovery across `wait`/`delayed`/`active` jobs so coalesced jobs drain cleanly without stranding.
- Strict startup validation for `INGEST_MAX_RECEIVING` and numeric `DUCKDB_*` / `INGEST_*` analytics environment settings.

### Fixed
- **10M-row report `BLOCKWISE_NL_JOIN` lockup**: Rewrote `e.session_id != ''` inside `LEFT JOIN ... ON` clauses in `report-sql.ts` and `stats-query.ts` to `s.id != ''` / `sm.session_id != ''`, restoring DuckDB `HASH_JOIN` and eliminating >15s report timeouts during concurrent ingestion.
- **Shutdown flush race**: Fixed `OrderedIngestQueue.close()` racing with microtask burst flushes so queued batches drain cleanly before closing Redis connections.

### Upgrade
- Upgrade **both** `app` and `analytics` images together: both processes adopt the updated queue batching/coalescing protocol and DuckDB ingestion engine. No breaking control-plane SQLite or DuckDB schema changes; existing `0.4.0` data volumes continue working in place.
- Align application and `@evumi/tracker` artifacts at `0.4.1`.

## [0.4.0] - 2026-12-11

### Added
- **Boards (custom dashboards)**: Team-scoped pages of widgets under `/:teamSlug/boards` — number, trend, breakdown, funnel, retention, current visitors and plain-text notes — each showing an existing report of one of the team's sites under a shared date range and comparison. Boards are personal or shared with the team; owners, admins and editors manage shared boards, every member may keep personal ones. A widget renders only when its reader can open the site; other sites appear as "no access" or "source removed" without their names. Boards can be duplicated, and saving is conflict-safe (`version`, 409 on a stale save). Limits: 30 widgets per board, 100 shared boards per team, 20 personal boards per member. MCP adds read-only `list_boards` and `get_board`.
- **Team-required two-factor authentication**: A team owner can require two-factor authentication of every member (Team settings → General → Sign-in security); the owner must have enrolled first. Members who have not enrolled keep their membership but are refused across the console, MCP and OAuth consent with `403` and `code: "two_factor_required"` until they enable it under Settings → Security; public sites stay readable. API keys, scheduled reports and host-platform grants are machine credentials and keep working. The members table shows each member's two-factor status, the invitation page tells an invitee the team requires it, and disabling two-factor warns about the teams that would refuse the account.
- **Umami import**: Site settings → Imports accepts a website's Umami event export (`.csv`, `.csv.gz`, or a `.zip` of CSVs; Umami Cloud's export or the documented self-hosted `psql` / MySQL query) with the same preview → publish → revoke steps as other imports. Events are reduced to daily history (visitors, sources, pages, entry/exit pages, locations, devices, browsers, operating systems, custom events) and merged into reports like Plausible and GA4 history. The import ends the day before the site's first collected event and never includes the current day. See `docs/umami-imports.md` for the mapping and what cannot be carried over (event properties, revenue, page titles, browser versions).
- **React Native / Expo SDK (`@evumi/tracker/react-native`)**: Screen views, custom events and revenue, engagement time from `AppState`, a consent switch, an optional per-install anonymous ID, and a persisted five-minute retry buffer, with helpers for Expo Router and React Navigation that report route templates (`/users/:id`). Native apps identify themselves as `EvumiApp/<version> (<device>; <OS> <version>; Mobile|Tablet)` and are reported as **Mobile App** with the app version as the client version. The mobile guide also documents the Events API for Swift, Kotlin and Flutter clients.

- **Web Vitals report**: More → Web Vitals (`/:domain/vitals`) shows p75, rating and good / needs-improvement / poor distribution for LCP, INP, CLS, FCP and TTFB, a p75 trend with comparison, and rankings by page, device, browser and country. Below 20 samples a value reads "Not enough data". Sites on the hosted script can enable the new `web-vitals` tracking option (`/js/script.web-vitals.js`); `captureWebVitals` accepts `routePatterns`. Public pages show it only when the new `vitals` section is enabled. MCP adds `query_web_vitals`.
- **Stripe revenue**: Site settings → Integrations connects a Stripe webhook signing secret (sealed with `TOKEN_ENCRYPTION_KEY`). Signed `POST /api/payments/webhook/stripe/:id` deliveries record checkout payments (`Payment`), subscription renewals (`Renewal`) and refunds (`Refund`, negative amount), idempotent by Stripe event id. `tracker.paymentAttribution()` / `serverTracker.paymentAttribution()` return a short-lived sealed token to pass as `client_reference_id`, so a payment is credited to the visit that started checkout without cookies; payments without one are counted under the source `Unattributed payment`.
- **OpenID Connect single sign-on**: `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` and related `OIDC_*` settings add "Continue with …" to sign-in. Accounts link by email only when the provider asserts a verified email; TOTP two-factor still applies; provider tokens are not stored. `OIDC_ONLY` disables password and email-code sign-in, with `bun scripts/admin.ts sso-break-glass` for time-boxed recovery. `/health/ready` reports `sso`.
- **Traffic anomaly alerts**: a notification rule kind `anomaly` compares the last complete hour or day with the same slot over previous weeks (median and MAD) and alerts on spikes, drops or both at low / medium / high sensitivity, with a learning state, one alert per episode and one recovery message. MCP notification tools accept it.
- **AI crawler metering**: `POST /api/v1/crawls` with a new write-only **Crawler ingest** key records AI-crawler requests from a site's own server, edge or access logs; human user agents are ignored and IPs are used only in memory to verify against operator-published ranges. More → Bot traffic gains an AI crawlers section (requests by operator, most-crawled pages, status mix, verified share, next to AI Assistants visitors), MCP adds `query_ai_crawlers`, and the server SDK adds `createCrawlReporter`, with a Cloudflare Worker (`deploy/cloudflare-crawl-meter`) and a log shipper (`deploy/crawl-log-shipper`).

- **JavaScript error tracking**: `tracker.captureException()`, an opt-in `errors.auto` capture of `onerror` / `unhandledrejection`, `EvumiErrorBoundary` for React, `captureErrors()` for React Native (`ErrorUtils`), and the hosted `js-errors` tracking option. Errors are sent as the non-interactive event `JavaScript Error` with a client-side fingerprint, scrubbed message (no query strings, emails or tokens) and the top five frames; extension and cross-origin "Script error." noise is only counted. More → Errors (`/:domain/errors`) groups issues by fingerprint with trend, issue detail and links to session timelines; members only, never on public pages. MCP adds `query_errors` and `query_error_issue`.
- **Ask (in-app AI assistant)**: with `AI_PROVIDER` (`anthropic` or `openai-compatible`), `AI_API_KEY` and optional `AI_MODEL` / `AI_BASE_URL`, members can ask questions about a site from the dashboard and get streaming Markdown answers with inline charts, tables and the queries used. It runs a dedicated read-only analytics toolset in-process under the asking member's access to that one site (covering traffic, comparisons, dimensions, goals, funnels, retention, errors, Web Vitals, bots/AI crawlers, Search Console and realtime), with parallel tool execution, prompt caching, JSON repair, circuit-breaking and Redis-backed limits on tool calls, time, concurrency, rate and daily use. Off until a team owner or admin enables it for the team; questions and aggregated results are sent to the configured provider. `/health/ready` reports `ai`.

### Changed
- API error bodies carry a `code` field next to `error` for refusals the console acts on (currently `two_factor_required`).
- A bare OkHttp User-Agent (an Android app that left the header unset) is no longer listed as an `isbot only` row under Bot traffic.

### Upgrade
- Upgrade **both** `app` and `analytics` images together: control-plane migrations add `teams.require_two_factor` (default off), the `boards` table, payment connections, `api_keys.crawl_ingest`, the per-team AI assistant setting and the OIDC single-link unique index; the analytics process gains the Umami staging path, payment attribution, Web Vitals queries and the crawl side table.
- Align application and `@evumi/tracker` artifacts at `0.4.0`.

## [0.3.2] - 2026-12-08

### Fixed
- **Self-tracking SPA navigation & route coverage**: `SelfTracking` now passes the actual pathname for SPA deduplication while keeping `routeTemplate` sanitization, fixing silently skipped pageviews when switching between site dashboards or documentation articles. Added missing route templates (`/:domain/retention`, `/:domain/settings/annotations`, `/share/:publicSiteId`, `/share/:publicSiteId/:view`, `/:teamSlug/sites`, `/:teamSlug/rollup`, `/teams/:teamId/settings/(notifications|agents)`, `/settings/admin/email`, and allowlisted `/docs/<slug>` subpaths).
- **Public-entry referrer & UTM attribution**: Self-tracking now preserves external `document.referrer` and standard campaign parameters (`utm_*`, `ref`, `source`) for visitors landing on public pages (`/`, `/docs*`, `/sites`, `/login`, `/register`), while keeping private/tenant routes sanitized and preventing retroactive referrer leakage after private entries.
- **`SELF_TRACKING_DOMAIN` normalization & mismatch warning**: Normalized `SELF_TRACKING_DOMAIN` (whitespace, case, `www.`, and origin-only URLs), rejected malformed values safely, and added a startup warning when `SELF_TRACKING_DOMAIN` is invalid or differs from the `APP_URL` hostname.

### Added
- **Per-pageview referrer suppression in `@evumi/tracker`**: Added optional `captureReferrer?: boolean` on `PageviewOptions` (preserved across bfcache restores; tracker-level `captureReferrer: false` remains authoritative).

### Upgrade
- Upgrading from `0.3.0` or `0.3.1` is an app-only change (no database migrations). Upgrading from `0.2.36` or earlier still requires upgrading both `app` and `analytics` images together.
- Align application and `@evumi/tracker` artifacts at `0.3.2`.

## [0.3.1] - 2026-12-08

### Added
- **Honk end-to-end encryption (`@evumi/honk` v1.1.0)**: Honk notification channels now deliver through `@evumi/honk` over Evumi's pinned public-only SSRF transport and accept an optional 32-byte base64 encryption key under **More options**. When configured, report titles, bodies, card HTML, and report URLs are sealed with AES-256-GCM before leaving Evumi so the gateway only sees routing metadata and ciphertext.

### Changed
- **Honk gateway default fallback**: Omitting `serverUrl` or passing an empty string on channel creation cleanly falls back to `https://honk.evumi.dev`, while custom self-hosted HTTPS origins remain supported under **More options**.
- **Hosted support email**: Updated `SECURITY.md` and hosted docs (`index.mdx`, `privacy.mdx`, `terms.mdx`) to `support@evumi.dev`.

### Upgrade
- Upgrading from `0.3.0` is an app-only change (no database migrations). Upgrading from `0.2.36` or earlier still requires upgrading both `app` and `analytics` images together.
- Align application and `@evumi/tracker` artifacts at `0.3.1`.

## [0.3.0] - 2026-12-08

### Added
- **MIT open-source release & brand assets**: Added `LICENSE` (MIT), `THIRD_PARTY_NOTICES.md`, `SECURITY.md`, `CONTRIBUTING.md`, workspace package license metadata, and a `1280×640` Open Graph / GitHub Social Preview (`apps/web/public/og-image.png`, `docs/brand/social-preview.png`) wired into landing and public routes.
- **Revenue analytics & attribution**: Currency-aware conversion goals, multi-currency FX conversion, revenue KPIs, page/source/funnel revenue attribution, Stats API revenue fields, and site setting to control client-side revenue collection.
- **Cohort retention analysis**: Day, week, and month retention cohorts with custom entry/return event pickers, DuckDB cohort SQL, HTTP API, MCP tool, embedded dashboard tab, dedicated **More → Retention** view, and RFC-4180 CSV export.
- **AI traffic & crawler diagnostics**: Dedicated `AI Assistants` acquisition channel, expanded search/social channel classification, 32 linear-time AI crawler detection rules, and server-side bot category filtering under **More → Bot traffic** (isolated from human metrics).
- **Multi-link sharing & multi-site rollups**: Multiple named share links per site with optional passwords, locked periods, locked segment snapshots, iframe embeds, team-wide multi-site rollup view, and upgraded `@evumi/analytics-react` components.
- **Site lifecycle & exports**: Site deletion with analytics cleanup, scheduled data retention policies, and full Plausible-compatible CSV/ZIP and raw event export.
- **Dashboard depth, tracker SDK & notifications**: Cross-session funnels, referrer/version/hostname breakdown tabs, page time-on-page and scroll-depth metrics, date stepping and keyboard shortcuts, `@evumi/tracker` anti-adblock subpath proxy, Web Vitals, Server SDK entry point, Slack/Discord notification channels, monthly report scheduling, and hardened SMTP delivery.

### Changed
- **Primary hosted domain & Honk gateway**: Switched hosted docs, OpenAPI server URL, landing examples, and README links to `https://evumi.dev`, and updated the default Honk notification gateway to `https://honk.evumi.dev`.
- **Runtime & storage hardening**: Eliminated unbounded DuckDB `sessions` ART indexes with background rebuilds, pruned old `ingest_batches`, added primary-node ingest caches, LRU daily salt cache, batched sequence allocation, Redis pipelining, bot backpressure, bounded DuckDB scans/writes, streaming 256 KiB JSON body limits, and route-level `noindex` headers.
- **Frontend performance**: Code-split heavy dashboard routes, charts, and docs manifest, parallelized chart annotations, and added an anonymous theme switcher.

### Fixed
- Preserved engagement events when browser identity is enabled.
- Bound `localTimestampSQL` bounds via a CTE in Plausible export queries to avoid DST placeholder duplication on Linux `tzdata`.
- Hardened `ogImageUrl` origin handling against non-`http(s)://` and `"null"` origins.

### Upgrade
- Upgrade **both** `app` and `analytics` images together for this release: control-plane SQLite migrations and DuckDB analytics queries/schemas both advance from `0.2.36`.
- If you rely on the default Honk notification gateway without an explicit override, ensure outbound access to `https://honk.evumi.dev` (or configure an explicit gateway URL under **More options**).
- Align application and `@evumi/tracker` artifacts at `0.3.0`.

## [0.2.36] - 2026-11-24

### Added
- Saved segments. Save the dashboard's filters under a name and apply them later as one `segment` filter that composes with others. Personal segments are visible only to their creator; site segments are shared with everyone who can view the dashboard and managed by team owners, admins and editors. The app server expands a segment after checking access, so editing it updates every view. Stats API v2 accepts `["is", "segment", [id]]`, and MCP adds `list_segments` and segment filters. Public share pages, Explore and SDK hosts never see segments.
- Chart annotations. Mark a release, campaign or outage on a site's trend chart, from the chart or Site settings → Annotations. Annotations are visible to dashboard members only, never on public pages. Scripts can add them with management keys through the Sites API (`/api/v1/sites/annotations`), host platforms through `POST /api/sdk/v1/sites/:id/annotations` with `sites:write` (an optional `externalRef` makes retries idempotent), and MCP lists them with `list_annotations`.
- Optional TOTP two-factor authentication in Settings → Security, with backup codes and "trust this device for 30 days". Password sign-in, email-code sign-in and MCP/SDK OAuth authorization all require the second factor before a session exists. Each code is accepted once; repeated lockouts escalate (15 minutes, 1 hour, 24 hours) and email the owner. Enabling it signs out other sessions. Accounts without a password re-authenticate by signing in again. Recover a lost device with `bun scripts/admin.ts disable-2fa <email>`, which also revokes sessions and OAuth tokens.
- `GEO_HEADERS` reads visitor location from a trusted edge, in priority order: `berth` (`X-Berth-Client-Country`, with `X-Berth-Client-IP` as the visitor address), `cloudflare`, `vercel` and `cloudfront`. Edge locations combine with the local MMDB: a country-only edge never discards a known city. `/health/ready` lists the sources in `geolocationHeaders`.
- `TRUSTED_PROXIES` limits forwarding and location headers to listed proxies (IPs, CIDRs, `loopback`, `private`, `cloudflare`). The visitor is the first untrusted address from the right; at a Cloudflare hop, `CF-Connecting-IP` is authoritative and Cloudflare location headers are read only from that hop. Unset keeps the previous behavior. `/health/ready` reports it in `trustedProxies`.

### Changed
- The Cloudflare gateway Worker forwards Cloudflare's visitor location (`x-evumi-client-*`, region and city percent-encoded); the origin gateway turns it into `cf-*` headers for authenticated requests only and removes forgeable location headers and, on Worker requests, `X-Berth-Client-*`.
- Host-platform grants that hold `sites:write` can now add annotations; the consent text says so. SDK errors with status 403 or 409 are returned as `forbidden` or `conflict` instead of 500.

### Fixed
- An IPv6 address with a zone ID in a forwarding header no longer fails the request with HTTP 500.
- A relayed request whose original peer is unknown no longer falls back to the sibling replica's address in handoff and lease modes.

### Upgrade
- Control-plane migrations add the `segments`, `annotations` and `two_factor` tables and the `user.two_factor_enabled` column. Existing sessions keep working. Analytics data and the analytics process are unchanged; an app-only upgrade is enough.
- If you use the Cloudflare gateway Worker, redeploy it together with this release; region and city from an older Worker are dropped.
- With `scripts/berth-gateway.ts`, leave `TRUSTED_PROXIES` unset: the gateway already rewrites forwarding and location headers.
- Align application and tracker artifacts at 0.2.36. Tracker collection and the event format are unchanged.

### Docs
- Guides for segments, annotations and two-factor authentication; geolocation, deployment and integration skills cover `GEO_HEADERS` and `TRUSTED_PROXIES`. `AGENTS.md` (with `CLAUDE.md` linking to it), `docs/server-architecture.md` and `docs/progress.md` describe the current architecture.

## [0.2.35] - 2026-11-18

### Added
- Honk notification channel. Teams can send reports, alerts and channel tests to the [Honk](https://github.com/evumi/honk) app with a bot token; the gateway defaults to `https://honk.evumi.dev` and can be changed under More options for a self-hosted one. Changing the gateway requires re-entering the token, which travels in the gateway URL. Delivery uses the existing pinned, public-only transport.
- Honk messages are cards laid out like the email report: Overview (lead number, trend, two-column metrics), Trend (chart, metrics, top sources and pages), Multiple sites (per-site metrics and a small trend), and alerts with a triggered/recovered badge, the condition and each site's value. Each card states its comparison once, colors follow the app's light/dark theme, and trends are inline SVG with an accessible title and a one-line range and peak caption that reads on its own in apps that skip SVG (Honk draws it from evumi/honk#25). Cards stay within Honk's 32 KB / 4 KB (zlib) limits by dropping later charts, rankings and scope, then falling back to the plain-text body.
- A retried Honk delivery reuses its message id, so Honk replaces it instead of adding a duplicate; gateway timeouts therefore retry automatically. Triggered alerts are sent as time-sensitive.

### Changed
- Alert snapshots record the condition that fired and the value each site was judged on, so a change alert that holds a confirmed baseline reports that change rather than the rolling one.
- The channel form asks for the bot token again, next to the field, when a Telegram or Honk endpoint is changed.
- Notification email escaping also encodes braces; rendered email is unchanged.

### Upgrade
- A control-plane migration rebuilds the notification credentials table to accept `honk`, keeping existing credentials and channel references. Analytics data is not touched.
- Align application and tracker artifacts at 0.2.35. Tracker collection and the event format are unchanged.

### Docs
- Notification guide and design rules cover Honk; `docs/design/honk-card-preview.html` (generated by `scripts/honk-card-preview.ts`) shows every card in light and dark.

## [0.2.34] - 2026-11-12

### Changed
- Report time buckets no longer call DuckDB's `timezone()` for every row. The UTC offsets of the query range are resolved once and inlined, with identical results across daylight-saving, half-hour and fractional zones. On 3M synthetic events, bucketing alone takes 127 ms instead of 484 ms and a 365-day daily series with unique visitors 201 ms instead of 377 ms (Stats API time dimensions and the dashboard's daily and monthly series).
- The analytics `events` table no longer has an `id` primary key. Its index had to stay in memory for every insert and, at the default 256MB limit, made the first write fail at about 3M events. At 1M events the file is 59 MB instead of 203 MB and memory after writes 9.4 MB instead of 107 MB. Queue replays are still rejected by batch id; a repeated receipt is checked within ±10 minutes of its time, twice the tracker's delivery limit, now a shared constant. Writes are slightly slower per batch (p50 2.32 ms vs 1.52 ms at 1M events), since that check scans the window rather than an index.
- Plausible CE publish rejects a repeated source receipt explicitly instead of relying on the removed key.

### Upgrade
- On first access after upgrading, each team's existing `events` table is rebuilt once without the key, as background analytics work rather than inside a request. A 3M-event table takes about 2 s; reports and intake go first, and the rebuild holds the analytics connection while it runs. If it fails, the team keeps using its keyed table and a warning is logged; the next start retries. The rebuild waits while the team has an active native migration. The DuckDB file does not shrink; free space is reused. No `schema_migrations` version is added, so native online migration between releases is unaffected. Deploy with `--upgrade-analytics`.
- Align application and tracker artifacts at 0.2.34. Tracker collection and the event format are unchanged.

### Docs
- Record the DuckDB storage micro-benchmark in the README and the benchmark guide, with a reproducible script (`packages/analytics/benchmarks/storage.ts`) and its evidence.

## [0.2.33] - 2026-11-12

### Changed
- The analytics SDK (`@evumi/analytics-react`) bundle hosts ship drops from about 720 KB to about 223 KB gzip. The report panels never show the map tab, so the SDK no longer bundles the world map; `@tanstack/charts` and `tailwind-merge` are now peer dependencies the host provides; brand icons are inlined compactly.
- Brand icons are smaller: `aitoolbox.png` is 64 px instead of 1024 px, 21 multi-size `.ico` icons hold a single 36 px image (same file names), PNGs over 36 px are scaled down. Every icon renders at 18 px, so nothing looks different.

### Fixed
- The SDK's type declarations build again (`apiErrorMessage` failed with TS2883).

### Added
- CI builds the SDK and checks its size budget: 235 KB gzip as shipped, 110 KB for code without icons. The build fails on a brand icon over 16 KB.

## [0.2.32] - 2026-11-10

Version 0.2.31 was tagged and its tracker package published, then its change was reverted; this release follows 0.2.30 in content.

### Fixed
- `/health/ready` answers within a 1.5 s deadline from one Redis round trip instead of scanning the queues, and names the reason when it is not ready. Under a Redis slowdown the old check ran past a platform health probe's timeout, which took a healthy instance out of rotation.
- A handoff candidate accepts its peer under the platform's alias address. The address check compared literal addresses and refused a peer that the platform reached through an alias, so a move to another node could not complete.
- The console reports a failed request as what it was. An HTML error page, an empty body or invalid JSON from a proxy used to surface as `Unexpected token '<'`; it now shows the HTTP status and a readable message, and an aborted request stays an abort.
- The online migration's baseline snapshot expires after 600 s without progress instead of 600 s after it began, with an absolute limit of 24 h. A large or slow copy no longer expires halfway and starts over.
- Baseline chunks continue from the previous row instead of rescanning the table for every chunk; the copy of 300,000 events dropped from about 78 s to about 17 s on a synthetic local data set.
- The receiver's request body limit is a stall limit of 15 s, not a total of 15 s, and the relay retries a response body cut short. A large chunk over a slow link used to time out on every retry.
- With several teams, prepared teams are caught up on an interval (`catchUpIntervalMs`, default 1000) and drained each round, instead of after every chunk of another team's baseline.

### Added
- Stage timings for the online migration and for same-volume handoffs (`Evumi migration`, `Evumi handoff` log lines; relay stage lines on stderr). They carry team IDs and durations, never row values, addresses or credentials.
- `EVUMI_MIGRATION_SNAPSHOT_IDLE_MS` and `EVUMI_MIGRATION_SNAPSHOT_MAX_MS` on the source analytics; out-of-range values fail at startup. Relay settings `chunkRows`, `requestTimeoutMs` and `catchUpIntervalMs`.
- `docs/native-online-migration.md` describes the stages, timeouts, settings and how to read the timings.

## [0.2.30] - 2026-11-10

### Added
- Online migration from local SQLite and DuckDB to S3 with Litestream seeding, native analytics capture, complete-team verification and durable writer handoff. The operator command records a receipt and coordinates the final write barrier, receiver shutdown and target admission. The migration guide covers single-node installations, incomplete synchronization, fresh S3 deployments and recovery after interruptions.
- Pre-commit resume and abandonment commands keep failed attempts recoverable. A committed source remains retired across restarts and forwards requests after the actual target writer becomes ready. The final handoff can make requests wait within the configured timeout and capacity limits.

### Fixed
- Instance gateways accept authenticated runtime handoff requests and derived collection tokens on the three intake configuration endpoints, allowing additional app replicas to serve ingestion.
- Final Litestream synchronization failures block migration commitment. One-use target admission and persisted generation checks prevent a stale local writer from reopening after cutover.
- Explicitly selected S3 buckets can use matching Berth storage bindings. Berth v0.1.16 adds the runtime binding validation and server-side service-variable copying used by the deployment guide.

## [0.2.29] - 2026-11-07

### Fixed
- A short Redis outage (a primary switchover, a restart) no longer floods the log. The team queue scheduler retried every 100 ms and logged every failed pass; it now backs off up to 5 s while Redis fails and logs one line when the outage starts and one when it recovers. The ingestion, import and GA4 workers log one line per outage instead of one per reconnect attempt. Each line names the error code or class, never the Redis message, which can carry connection addresses.

## [0.2.28] - 2026-11-06

### Fixed
- Reconnecting an SDK host (Berth) always shows the consent page again. better-auth remembered the first consent, so later connects of the same client skipped the page that binds the authorization to its per-domain grant; the token then had no grant and `GET /api/sdk/v1/grant` answered 401, which Berth reported as `grant_failed`. Consent is now forgotten once the page has bound the grant, and consent already remembered for SDK clients is cleared on upgrade.

### Added
- Rejected SDK bearer tokens are logged as one `sdk_auth` line with the reason (unverified token, audience, scope, missing or revoked grant, client mismatch), the client ID, method and path. The token itself is never logged.

## [0.2.27] - 2026-11-06

### Fixed
- Embedded analytics hosts can read an authorized site summary with their SDK bearer token. The origin gateway now admits single-site GET requests to token validation, and the endpoint enforces the grant's site and team scope. Previously Berth showed a permission error despite successful authorization because the gateway blocked the request and the endpoint required an Evumi browser session.

## [0.2.26] - 2026-11-06

### Fixed
- An SDK host now gets one grant per host domain instead of one per team. Berth connects each service separately with its own domain, so connecting a second service of a team replaced the first service's sites and cut off its reports. Existing grants and their tokens are kept. A host whose sites were replaced this way reconnects once to get its own grant again.

## [0.2.25] - 2026-11-06

### Fixed
- Berth enrollment and analytics reports work behind the origin gateway. Berth reaches the instance through its own ingress, not the CDN that adds `x-evumi-gateway`, so the gateway refused the enrollment check and Evumi never appeared as the team's analytics provider. Discovery, OAuth metadata, the token and revocation endpoints, and bearer-authenticated SDK grant, site and report calls now pass without the gateway secret; pages and session requests still need it.

## [0.2.24] - 2026-11-06

### Added
- The images declare the DuckDB writer protocols analytics implements in the `dev.berth.duckdb.writer` label: `handoff-v1` on the plain image, `handoff-v1,lease-v1` on the object-storage image. Berth checks the label before it overlaps old and new analytics containers.
- Analytics reads `DUCKDB_DATA_DIR` (falling back to `ANALYTICS_DATA_DIR`), and app and analytics advertise `BERTH_INSTANCE_HOST` (falling back to `EVUMI_HANDOFF_HOST`), the generic names Berth sets.

### Changed
- When the host platform sets `DUCKDB_WRITER`, analytics refuses to start unless it runs that protocol (`handoff-v1` needs `EVUMI_HANDOFF=1`, `lease-v1` needs `EVUMI_OWNERSHIP=redis`), so a misconfigured instance never becomes a second writer.

## [0.2.23] - 2026-11-06

### Fixed
- `@evumi/analytics-react` is built with React's production JSX runtime. It imported `jsxDEV` from `react/jsx-dev-runtime`, which React's production build leaves undefined, so a host's analytics page failed with "(0, x.jsxDEV) is not a function". The build now fails if any output imports the dev runtime. The server images are otherwise unchanged from 0.2.22.

## [0.2.22] - 2026-11-05

### Fixed
- Multi-node lease owners may advertise a private single-label hostname (such as a host platform's per-instance alias) as `EVUMI_HANDOFF_HOST`, so a standby on another node can reach the holder. Private IPv4 addresses work as before; all-digit labels are refused.

## [0.2.21] - 2026-11-05

### Added
- Analytics SDK for host platforms such as Berth: an audience-bound `/api/sdk/v1` report API, OAuth grants that a team owner or admin approves per site and can edit or revoke from team settings, and the `@evumi/analytics-react` dashboard components.
- Host enrollment: `/.well-known/evumi` publishes the instance identity and signs enrollment proofs, and an enrolled host's OAuth client is shown as managed. Hosts can only be granted the site that matches their domain.

### Fixed
- Without `TOKEN_ENCRYPTION_KEY`, discovery and grant lookups answer 503 with the setting to configure instead of failing with 500.

## [0.2.20] - 2026-11-05

### Added
- Multi-node mode: with `EVUMI_OWNERSHIP=redis`, a Redis lease (TTL, self-fencing, monotonic generation) replaces the shared ownership file. The holder restores the control database from object storage and replicates it with Litestream, and every app replica answers event intake itself, reading site configuration from the current holder.

## [0.2.19] - 2026-11-03

### Fixed
- Allow browsers and shared caches to cache public static images, including browser icons, favicons and brand images, for one day. Hashed assets retain their existing one-year immutable cache policy; other unversioned files still require revalidation.

## [0.2.18] - 2026-11-02

### Fixed
- Upgrade all Docker stages and CI jobs from Bun 1.3.14 to Bun 1.4.4, retaining the container ownership recovery introduced in v0.2.17.

## [0.2.17] - 2026-11-02

### Fixed
- Exit app and analytics processes when ownership admission fails so Docker can detect failed startup.
- Persist a private, per-container writer identity for Linux PID 1; the same restarted container can reclaim its own compatible ownership through the existing CAS lock. Other containers cannot steal a live owner, and fenced or locked records still fail closed.
- Verify abrupt PID 1 failure and Docker automatic restart with two isolated containers and persisted SQLite writes.

## [0.2.16] - 2026-11-01

### Fixed
- Release handoff request accounting when a client disconnects before a response is returned or during streaming. Wait for the runtime operation and response-body cancellation to settle before allowing ownership transfer.
- Add real HTTP disconnect regressions covering delayed response creation and asynchronous stream cleanup. This prevents new leaked request counters; an already-stranded older process still requires operator recovery.

## [0.2.15] - 2026-10-31

- Schedule analytics work in light, report, write and background lanes on the single DuckDB connection. Current visitors and health no longer wait behind a full page; writes run within 1 s and background bot writes within 10 s.
- Share identical report denominators within one committed write generation. A 28-day dashboard page drops from seven denominator queries to one; any completed write invalidates the cache.
- Propagate request cancellation from dashboard queries through the app server and internal HTTP into the analytics queue. Aborted reports leave the queue or interrupt their running query; health reports `cancelled` and `interrupted`.
- Poll handoff ownership every 1 s when idle and wake the target instance on rollback assignments. Ownership safety still relies on the record CAS, mutex and database lock.

## [0.2.14] - 2026-10-31

- Finalize all live SQLite statement handles, including uncached ORM queries, before completing ownership handoff. Use strict database close so a lingering connection cannot be reported as safely released.
- Cover retained and garbage-collected ORM queries, repeated database reopen, and repeated app cancellation/rollback. This prevents stale owners from retaining WAL resources after a nominal close.

## [0.2.13] - 2026-10-31

- Release HEAD responses from the handoff drain counter after cancelling their unused response body. Bun does not consume HEAD bodies, which previously left completed requests counted forever and blocked subsequent deployments.
- Add a real HTTP HEAD regression that verifies a later candidate takes ownership without concurrent writers. Already-running older processes with leaked counters still require controlled recovery; this fix does not bypass their drain guard.

## [0.2.12] - 2026-10-30

- Serialize concurrent app and analytics ownership admission instead of permanently rejecting a candidate that encounters an in-progress handoff. Keep one database writer and retain fencing for failed cleanup and incompatible versions.
- Make readiness local to the admitted instance: failed candidates return 503 even when they can forward requests. Forwarders verify the current owner's authenticated identity and availability before reporting ready.
- Settle an accepted handoff before shutting down a cancelled candidate, then return ownership safely. Repeated shutdown requests share the same completion.
- Add concurrent-start, cancellation, failed-readiness and owner-loss regressions. Validate upgrades from the previous official image with isolated gVisor containers, synthetic login, continuous intake and durable event counts.

## [0.2.11] - 2026-10-30

- Add opt-in, authenticated native analytics migration endpoints and an operator HTTP relay. The analytics owner exports bounded MVCC snapshot chunks while normal receipt ingestion continues, preserving native event/session identities, imported history, bot data and repair audit records.
- Journal typed committed mutations atomically with their source data, including delayed-event session merges, attribution changes, bot retention and ingestion deduplication. Receiver chunks, delta data and replay cursors commit together; changed replays and gaps are rejected.
- Bound snapshot lifetime and journal growth, require a separate migration credential, and keep receiver consumers disabled. Administrative import writes and repairs are fenced while a source migration is active. No SQL or client-selected filesystem paths are accepted.
- This release supplies the migration transport; it does not switch production traffic or automatically migrate control state. Deploy both endpoints, validate a current baseline and continuously catch up before a separately verified final ownership transfer.

## [0.2.10] - 2026-10-30

- Include the opt-in ownership handoff, retained dashboard assets and origin-gateway validation prepared for 0.2.9. Existing installations keep handoff disabled; migration rehearsals are not a production migration API.
- Fix signed S3/R2 extension installation by supplying system CA certificates and a writable extension directory while retaining TLS and signature verification. Validate AMD64 and ARM64 containers on matching native Blacksmith runners.
- Align application and tracker artifacts at 0.2.10. Update application and analytics with one analytics owner and preserve database backups. Versions 0.2.8 and 0.2.9 did not complete publication.

## [0.2.9] - 2026-10-30 (unreleased)

- Add opt-in application and analytics ownership handoff, retained dashboard assets and origin-gateway validation for staged deployments. Handoff remains disabled unless explicitly configured; the migration rehearsals do not constitute a production migration API.
- Include the Blacksmith CI and versioned object-storage image work from the incomplete 0.2.8 release. Create the extension directory with the runtime user's ownership and reset ARM64 QEMU registration before image validation and release builds.
- Align application and tracker artifacts at 0.2.9. Existing local-storage installations retain their deployment configuration; update application and analytics with one analytics owner and preserve database backups.

## [0.2.8] - 2026-10-29

- Run CI, Docker image checks, releases and image exports on Blacksmith runners. Keep AMD64 and ARM64 coverage, using QEMU for ARM64 checks, and disable Docker build caches.
- Publish a matching versioned object-storage image with signed DuckDB S3/R2 extensions, built from the exact base image digest of the release.
- Align application and tracker artifacts at 0.2.8. Application behavior, event formats and database schemas are unchanged.

## [0.2.7] - 2026-10-25

- Show Doubao and Vercel logos in source reports for brand names and matching source domains, including Doubao subdomains and Vercel deployment subdomains.
- Keep Vercel visible in dark mode and bundle both logo assets locally. Preserve exact-host and subdomain matching so lookalike domains keep the generic icon.
- Align application and tracker artifacts at 0.2.7. This is an application-only upgrade from 0.2.6; analytics queries, event formats and database schemas are unchanged.

## [0.2.6] - 2026-10-25

- Show complete trend-chart y-axis ticks above the highest visible value: a peak of 95 reaches 100, and a peak of 128 retains 20-unit ticks through 140.
- Draw the incoming segment of the current site-local hour as a dashed line, restoring completed hours to solid lines as time advances. Respect fractional UTC offsets and repeated daylight-saving hours.
- Align application and tracker artifacts at 0.2.6. This is an application-only upgrade from 0.2.5; analytics queries, event formats and database schemas are unchanged.

## [0.2.5] - 2026-10-23

- Advance dashboard and realtime report cutoffs when the page becomes visible again or the network reconnects. Avoid redundant focus refetches with the old cutoff; paused realtime views remain paused.
- Reuse verified portable Web, i18n and tracker build assets across release image architectures, and restore architecture-specific caches from main to reduce duplicate compilation.
- Align application and tracker artifacts at 0.2.5. This is an application-only upgrade from 0.2.4; analytics queries, event formats and database schemas are unchanged.

## [0.2.4] - 2026-10-22

- Include the overview latency and query optimizations prepared for 0.2.3, whose release was cancelled before publication.
- Keep the previous complete overview and comparison pair visible during same-report refreshes, preventing metric deltas and comparison curves from flashing empty. First loads and changed dates or filters still show current data immediately.
- Align application and tracker artifacts at 0.2.4. Upgrade analytics before the application when upgrading from 0.2.2; collection formats and database schemas are unchanged.

## [0.2.3] - 2026-10-22 (unreleased)

- Render current overview metrics and trend immediately; load comparison values independently, so a slow previous period no longer blocks the first chart.
- Add a lightweight metrics endpoint and MCP `query_metrics` tool for totals without another trend or whole-site timestamp scan. Align daily imported comparison curves only when chart comparison is enabled.
- Reuse import metadata and calendar-day boundary calculations within each authorized analytics request, including rankings and goals. Preserve import revocation, timezone/DST and single-writer semantics.
- Load explicitly selected properties without waiting for the property menu, and keep comparison results tied to the current response during refreshes. Automatic refreshes keep the previous complete metrics, deltas and comparison curve until the new comparison settles, instead of briefly clearing them.
- Align application and tracker artifacts at 0.2.3. Upgrade analytics before the application for the new metrics route; collection formats and database schemas are unchanged.

## [0.2.2] - 2026-10-22

- Give overview, current visitors, each dashboard ranking, properties, funnels, Explore, bot reports and detail cards dedicated statistics endpoints. Overview computes only its metrics and trend; current visitors always uses the server's current five-minute window.
- Load cards with independent TanStack Query caches, loading, errors and retries. Fetch only active tabs, refresh historical cards together and prevent overlapping realtime polling. Separate SEO overview and each ranking query.
- Expose dedicated MCP tools for the same cards. MCP clients must refresh tool discovery after upgrading: `query_report`, `query_realtime` and `query_seo` are replaced by named tools. Legacy HTTP report and combined SEO endpoints remain compatibility adapters.
- Preserve site authorization, public-data masking, bounded paging and the single analytics-process ownership of DuckDB. Update OpenAPI and integration guidance.
- Align application and tracker artifacts at 0.2.2; tracker collection and database schemas are unchanged. Upgrade both the application and analytics service for the new card query paths.

## [0.2.1] - 2026-10-22

- Keep the public landing page accessible to signed-in visitors and show localized dashboard links in its navigation, hero and footer.
- Preserve existing team routing after login and keep landing animations running when the session updates.
- Fit the signed-in navigation and language switcher on narrow mobile screens.
- Refresh English and Chinese project documentation to describe Evumi directly and clarify historical verification and deployment records.
- Align application and tracker artifacts at 0.2.1; analytics, collection, queues and database schemas are unchanged.

## [0.2.0] - 2026-10-22

- Add a public bilingual (English / Simplified Chinese) marketing landing page at `/`; signed-in visitors still continue to `/sites`.
- Include a live query console, AI/MCP terminal, product and pipeline demos, an API explorer, self-hosting and docs sections, and a dark footer with an animated wordmark; illustrative figures are fixed sample data.
- Animate dot-matrix scenes, typing demos, scroll reveals and icons; pause off-screen and in hidden tabs, clean up on navigation, and respect reduced motion. Typed and rotating content reserves its height so the page never jumps.
- Hide the landing navigation while scrolling down past the first screen and restore it on upward scroll.
- Point landing links at concrete documentation guides; allow `EVUMI_DEV_API_URL` to override the development API proxy.
- Align application and tracker artifacts at 0.2.0; tracker collection, the analytics writer and the control database are unchanged. Landing copy is kept as supplied and was not separately validated against production deployments.

## [0.1.29] - 2026-10-22

- Add encrypted single-recipient email notification channels through the deployment's Resend configuration, with masked recipients and stable delivery idempotency.
- Deliver daily and weekly reports using overview, trend and multiple-site templates, real hourly/daily visitor data, inline PNG charts, and HTML/plain-text email.
- Let instance administrators limit email channels and daily notification attempts per team; preserve the shared recipient quota and existing credentials during migration.
- Align web and MCP report configuration, improve mobile notification settings, and translate email and Feishu labels.
- Align application and tracker artifacts at 0.1.29; tracker collection and the analytics writer are unchanged. Back up the control database and preserve the encryption key before upgrading the application.
- Automated and browser preview checks do not establish real email delivery or Gmail/Outlook compatibility; those remain separate validation steps.

## [0.1.28] - 2026-10-21

- Clarify that Bark channels require the push Key from the app's home-screen URL, not the Device Token shown in device information.
- Explain unrecognized Bark push keys with actionable Chinese and English errors without storing or exposing credentials echoed by the provider.
- Document Bark history-saving settings and message expiry separately from delivery acceptance.
- Align application and tracker artifacts at 0.1.28; tracker collection and analytics queries are unchanged.

## [0.1.27] - 2026-10-21

- Fix notification HTTP bodies never being dispatched under Bun, while retaining public-IP destination pinning and original-host TLS verification.
- Send channel tests once per explicit request. Stop automatic retries when receipt is uncertain; explicit retries preserve attempt counts and require duplicate-risk acknowledgement.
- Default Bark to its official server and place self-hosted URL overrides in optional settings. Display endpoint URLs as readable inputs while preserving encrypted credentials.
- Refresh open delivery details and explain delivery failures in Chinese and English.
- Align application and tracker artifacts at 0.1.27; tracker collection and analytics queries are unchanged.

## [0.1.26] - 2026-10-21

- Add team notification settings for Telegram, Feishu, Bark and generic webhooks, with draft rules, previews, delivery history, schedules, alerts and recovery messages.
- Expand MCP analytics and allow explicitly authorized AI clients to configure notification channels, credentials and rules through scoped, expiring team grants.
- Protect credentials with encryption, enforce destination and site permissions, and deliver through a durable outbox with bounded retries and rate limits. Preserve revoked ownership during upgrades and OAuth client removal.
- Retain confirmed drop-alert baselines across empty rolling windows and process restarts. Replay successful send requests after preview cleanup without duplicate delivery, while checking current authorization.
- Refine notification dialogs, tables and menus using the shared interface components.
- Align application and tracker artifacts at 0.1.26. This is an application-only upgrade with additive control-database migrations; tracker collection and the analytics writer are unchanged.

## [0.1.25] - 2026-10-21

- Allow team URL identifiers containing 4–64 lowercase letters or numbers, with the same validation in the browser and API. Keep generated identifiers and public share identifiers at six characters.
- Preserve current and historical team URL uniqueness and redirects. Reject unavailable system identifiers with a neutral inline message, and keep field errors readable without browser validation bubbles.
- Update Chinese and English guidance and errors to refer to URL identifiers consistently.
- Include the isolated one/two/four-process analytics benchmark harness and its explicitly dated local smoke evidence. This is a test tool, not a production topology change or a new capacity result.
- Align application and tracker artifacts at 0.1.25. No tracker collection changes, historical data rewrite or analytics process restart are required.

## [0.1.24] - 2026-10-21

- Add bounce rate and visit duration to compatible breakdown detail tables, including browsers, operating systems and devices. Keep event and property reports focused on their available metrics.
- Sort names, visitors, bounce rates and visit durations on the server before pagination, with stable ordering across native and imported data. Compute session-weighted metrics and show unavailable imported values as missing rather than zero.
- Preserve search, filtering and responsive table behavior; include exact metric values in CSV exports and prevent exports while results are changing.
- Upgrade both the application and analytics service. No historical data rewrite is required. Application and tracker artifacts are aligned at 0.1.24; tracker collection behavior is unchanged.

## [0.1.23] - 2026-10-21

- Keep realtime globe location markers compact (6–11 CSS pixels), with bounded growth based on visitor counts. Preserve geographic detail as traffic increases and keep marker size stable when zooming.
- Improve dense-location selection with a larger invisible hover target, nearest-point matching, subtle outlines and a compact highlight drawn above neighbouring markers. Apply the same presentation to city and country views.
- Include the Cloudflare gateway forwarding safeguards and sanitized delivery diagnostics added after 0.1.22, plus direct SDK import guidance for integrations. Existing gateway deployments must be updated separately when needed.
- Align application and tracker artifacts at 0.1.23; tracker collection behavior is unchanged from 0.1.22. This application upgrade does not require restarting the analytics writer or rewriting historical data.

## [0.1.22] - 2026-10-20

- Open the current team's site directory automatically after sign-in, including authorized private and unlisted sites. Keep the existing domain report routes and provide an explicit switch between `/:teamSlug/sites` and the public Explore directory.
- Separate public sharing from publishing to Explore. Only explicitly listed public sites appear in `/sites`, for both anonymous and signed-in visitors; identity hiding, path hiding and report permissions remain enforced.
- Introduce six-character team URLs and `/share/:publicSiteId` links. Administrators can edit unique team slugs, historical links remain compatible, and the transactional control-database migration preserves internal IDs and leaves existing sites unlisted.
- Show metric changes against the comparable previous period, including bounce-rate direction and zero-baseline handling. Keep the report toolbar on one row at narrow widths while preserving the responsive metrics layout.
- Include the tracker, collection and map improvements from v0.1.21 unchanged. App and SDK versions remain aligned; existing deployments must back up their control database before upgrading.

## [0.1.21] - 2026-10-20

- Fix tracker events lost before reaching Evumi. The SDK bundles the upstream tracker instead of loading a separate chunk that, once failed, stayed broken for the page in Vite, native ESM and Turbopack builds and delayed the first event by a round trip. Events are sent at once (up to eight in flight) rather than behind a slow response; after a failure the oldest event probes alone so engagement cannot overtake a retried pageview. On page hide or exit, buffered events are sent with `sendBeacon` and stay buffered, so a 500/503 is retried on the next departure or the next Evumi page in the same tab, deduplicated by event ID.
- Share `window.plausible` with a Plausible script on the same page: neither tracker blocks or hijacks the other in either load order. The SDK no longer binds `window.plausible` and only refuses to start beside an Evumi script reporting to the same server.
- Follow Plausible pageview rules in the SDK: a pageview when the pathname changes, the first pageview of a hidden or prerendered page deferred until shown, and a pageview after a back/forward-cache restore. `navigationId` is deprecated and ignored.
- Read the visitor address in Plausible's RemoteIP order (`X-Plausible-IP`, `CF-Connecting-IP`, `B-Forwarded-For`, first `X-Forwarded-For`, `Forwarded`, socket) so proxies and CDNs no longer collapse visitors; `TRUST_PROXY` now governs authentication rate limits only. Hash the registrable root domain like Plausible, so subdomains share a visitor. Lower-case domains before removing `www.`.
- Add the site setting "Exclude data center and VPN networks" (off by default), using a bundled X4BNet list that keeps iCloud Private Relay. Drops appear in Bot traffic as "Data center network".
- Log one privacy-preserving JSON line per `/api/event` request (request ID, Cloudflare Ray, status, outcome or drop reason, receipt IDs); `INTAKE_DIAGNOSTICS=false` disables it. Forward `X-Request-ID` from nginx to correlate it.
- Realtime shows a draggable, zoomable dotted globe with visitor-sized city/country bubbles and a linked ranking; the overview country map can be zoomed and panned. City breakdowns include approximate coordinates.
- Upgrade the collector and analytics service before consumers upgrade `@evumi/tracker`. Historical gaps are not backfilled.

## [0.1.20] - 2026-10-19

- Support MCP 2026-07-28 discovery and per-request metadata with the official server SDK while retaining legacy Streamable HTTP clients. Preserve OAuth, site grants, revocation and request-size limits; verify both transports over real HTTP.
- Add a dedicated Public settings section with per-report visibility, optional site-name and domain masking, stable anonymous sharing links, and optional page-path masking.
- Enforce public restrictions on report APIs, filters, saved funnels, exports and combined detail reports for anonymous visitors and signed-in non-members. Authorized members retain full access, and public query caches are isolated from member data.
- Update English MCP documentation, integration guidance and the design skill. Existing public sites retain their current visibility until an administrator changes the settings. This application-only upgrade leaves the analytics writer running.

## [0.1.19] - 2026-10-19

- Retry transient collection failures in the hosted scripts and npm SDK with a five-minute, 64-event, 256-KB session buffer. Preserve event IDs across retries and reloads; honor Retry-After and collection opt-out.
- Deduplicate receipt IDs per site and retain bounded event queue age. Reconcile delayed pageviews with session first touch, entry/exit pages and midnight visitor identities. Keep legitimate repeated events distinct.
- Add network failure, lost-response, reload, backpressure, expiry and compiled hosted/compat/SDK regression coverage. Document upgrade order and recovery limits in integration and deployment skills.
- Upgrade the collector and analytics service before SDK consumers. This release does not recover previously lost requests or guarantee delivery after a tab closes or the buffer expires.

## [0.1.18] - 2026-10-19

- Include the MCP bot-report pagination fix from 0.1.17, whose release stopped during tests before publishing artifacts. Bot reports now honor page sizes from 1 to 100 with stable offset pagination and unchanged totals.
- Make the hostile User-Agent timeout test independent of normal-request warm-up timing on busy CI runners. Keep production classification limits and fallback behavior unchanged.

## [0.1.17] - 2026-10-19

- Honor the requested bot report page size throughout MCP, HTTP reports and the analytics service. Keep the default of 25 rows, support 1–100 rows and preserve stable offset pagination and whole-report totals.
- Add pagination regression coverage against DuckDB and authenticated report/MCP requests. Update MCP documentation and the integration skill with the supported limits.

## [0.1.16] - 2026-10-19

- Extend read-only MCP to filtered site reports, session timelines, journeys, bot traffic, realtime activity and Search Console SEO; document date, geographic and import coverage semantics in the downloadable integration skill.
- Fix MCP initialization over real HTTP on Bun 1.3.14. Add network-level OAuth, site isolation, token refresh/revocation, and request-size regression coverage.
- Keep ingestion available during bot-classifier failures, bound classification work and restart attempts, and align bot detection with Plausible.
- Correct hourly report buckets across daylight-saving transitions and enforce authentication rate limits using trusted client addresses.
- Expand app/browser identification, complete English team invitations and configurable email delivery limits, and continuously refresh the public demo with isolated synthetic data.
- Add collector clock diagnostics and audited timestamp repair tools, and improve dual-registry tracker publication verification.

## [0.1.15] - 2026-10-16

- Fix dual-registry tracker releases by explicitly selecting both the default and scoped npm registry for metadata, publish and tag operations.
- Default repository installs to public npm while retaining the private GitHub Packages mirror.

## [0.1.14] - 2026-10-16

- Publish the tracker to public npm and retain the private GitHub Packages mirror with identical archive verification. Update installation guides and integration/deployment skills for npm and self-hosted collector origins.

- Bundle English Markdown guides and API reference at `/docs` on the application domain.
- Unify account settings with Profile, Security and API keys navigation; add saved Oreo personal avatars.

- Add Chinese and English console languages with Paraglide, request-isolated server rendering, a persistent language preference, and localized dates, numbers and action feedback. Keep shared report URLs unchanged.
- Unify account, team, site and report menus with aligned icons, exact current-page states and accessible controls. Split team settings into General, Members and Integrations routes, with a mobile tab bar and a standard member table.
- Add team name/logo editing, role and invitation management, personal profile/password settings, and a separately authorized instance administrator view for users, teams and sites.
- Support encrypted team-level Google OAuth clients reused by site Search Console and GA4 grants, with client-change detection and reconnect requirements.
- Add common domestic and international app-browser, vendor-browser and operating-system recognition for new events, including explicit HarmonyOS markers and Electron versions. Expand local browser and referrer brand icons.
- Show quantities from 5,000 as 5k/5.2k while retaining exact accessible values, API responses and exports. Add external page links to path rankings without covering proportional bars.
- Add success/error toasts for copy and settings actions. Provide English Mintlify Markdown/OpenAPI documentation, detailed API key guidance and credential-free query examples.


## [0.1.13] - 2026-10-16

- Include geographic attribution, country/region/city interpretation, unknown-location handling and MCP query examples in the site-specific AI integration skill.
- Add GeoIP database, trusted proxy and end-to-end validation steps to the deployment skill, and geographic display rules to the UI skill. Link these instructions from both README languages and site settings.

## [0.1.12] - 2026-10-16

- Use Compose `up --no-start --no-deps` to prepare the inactive app slot. This supports the deployed Compose CLI and avoids touching analytics/Redis dependencies before health checks. Includes the dashboard, download and rolling deployment improvements from 0.1.11.

## [0.1.11] - 2026-10-16

- Keep report cards visible during focus and polling refreshes; isolate snapshots across sites, dates and filters. Replace the trend data dialog with a CSV download at the top right.
- Add a health-checked, two-slot application deployment runner for host Nginx, with connection draining, retained hashed assets, consistent SQLite backup and automatic routing rollback. Keep the single analytics writer running for application-only upgrades.
- Retry read-only analytics queries after connection loss within the existing 20-second deadline and a bounded wait queue; never retry mutations automatically.
- Show the current report in navigation, align icons and labels, and add the official QQ Browser icon.
- Hide the chart focus outline on pointer clicks while retaining keyboard focus and hover tooltips.
- Return the actual release version from the liveness endpoint.

## [0.1.10] - 2026-10-16

### Fixed

- Show imported daily totals and breakdowns when a dashboard defaults to hourly charts. Use an explicitly labeled daily chart and align comparison resolution without inventing hourly data. Partial-day and unsupported-filter exclusions remain explicit.
- Include the geolocation, Mobile App classification, and audited dimension repair fixes from 0.1.9. That tag failed release validation before publishing artifacts because its changelog heading was malformed; this release supersedes it.

## [0.1.9] - 2026-10-16

- Identify anonymous iOS and Android webviews as Mobile App while preserving explicit app browser names.
- Expose whether GeoIP is configured in intake readiness, and document deployment verification and low-disk mmap operation.
- Add an internal, audited, idempotent repair operation for missing dimensions matched against a second collection source. Existing events, visitor identities, and funnels are preserved.
- Prevent caching of live visitor summaries.


Versioned entries below are used verbatim in GitHub Releases. The application and
tracker share a release version; Docker and npm artifacts are recorded in each
release manifest. See [publishing](docs/publishing.md) for the tag workflow.

## [Unreleased]

## [0.1.8] - 2026-10-16

### Fixed

- Add an explicit administrator migration policy for complete GA4 days that overlap
  native collection: use GA4 in aggregate reports and Stats APIs while retaining
  native events for funnels, journeys and session details.
- Persist the source preference atomically with publication, preserve site isolation
  and published-source conflict checks, and restore native aggregates on revocation.
- Keep the normal import workflow strict: overlapping raw data is rejected unless
  the operator explicitly chooses this GA4-only policy.

## [0.1.7] - 2026-10-16

### Fixed

- Reuse verified Plausible CE package metadata during chunk staging while checking
  the stored site, checksum and current state on every write.
- Decode historical aggregate and session JSON once per row and limit reconciliation
  to the needed columns, reducing memory use when migrating multi-year histories.
- Document isolated memory budgets for bulk upload helpers so migrations do not
  share the live collection application's container limit.

## [0.1.6] - 2026-10-16

### Fixed

- Decode normalized Plausible CE event rows once during atomic history publication,
  avoiding repeated JSON allocations that exhausted small DuckDB memory limits.
  A regression test verifies wide event properties, metric counts and idempotent
  publication under a 64 MB database budget.

## [0.1.5] - 2026-10-15

### Added

- A reusable deployment skill covering Docker on a user-owned VPS, external Redis,
  SQLite persistence, private R2 object storage, Resend, Google OAuth, verification
  and rollback. Both README languages include its installation and usage.

### Fixed

- Accept explicitly known Plausible CE compatibility columns when migrating older
  installations, preserving the original alias values for audit while retaining
  type validation and rejection of unknown columns.

## [0.1.4] - 2026-10-15

### Changed

- Give Realtime, Pages, Events, Sessions, SEO and Bot Traffic their own site paths.
  Settings use `/domain/settings/section`, with GA4 and CE imports under
  `/settings/imports/ga4` and `/settings/imports/ce`. Existing query-based links
  redirect without adding browser history; dates and filters remain shareable.
- Keep site access checks across all report and settings routes, update Google
  OAuth return paths, and anonymize the new paths in dashboard self-tracking.

## [0.1.3] - 2026-10-15

### Changed

- Open site reports on today in the site's reporting timezone. Default overview,
  date, settings and import values no longer clutter shared URLs. Existing links
  are normalized; explicit filters, custom dates and comparisons still round-trip.
- Remember local breakdown tabs per site without changing the report URL.

### Fixed

- Preserve Plausible CE hostname allowlist semantics during configuration import,
  including deny-only lists, wildcard matching, preview and conflict-safe rollback.
  Hostname restrictions apply before queueing both human and bot events, alongside
  existing origin and traffic rules. Site settings distinguish a disabled allowlist
  from an enabled empty list that rejects every hostname.

## [0.1.2] - 2026-10-15

### Added

- Better Auth email verification-code sign-in and registration through Resend,
  with hashed, expiring, single-use codes and existing password login retained.
- Explicit public, read-only site reports. Private sites remain membership-gated;
  site settings and mutations require edit or administrative permission.
- WeChat, WeCom, QQ, Alipay, Weibo and other embedded-browser classification,
  with app markers taking precedence over Chrome/Safari engine markers.
- Opt-in dashboard self-tracking with normalized tenant routes and no query
  strings or document referrer. Tracker clients can set `captureReferrer: false`.

### Changed

- Use Better Auth client sessions and organization APIs. Migrate existing teams
  and memberships without changing team, site, user or session identifiers.
- Restrict organization rosters to administrators and remove obsolete site grants
  immediately when a member leaves or is removed.

### Fixed

- Register Better Auth and MCP HTTP methods explicitly so the production web
  fallback cannot shadow session, organization or MCP GET requests.
- Failed verification-email sends return an error instead of claiming success.
- Preserve MCP OAuth authorization across password and email-code sign-in.
- Recheck report visibility and member permissions on every server request;
  public analytics access never exposes account or integration credentials.


## [0.1.1] - 2026-10-15

### Changed

- Install production-only Docker dependencies and explicitly declare Elysia runtime peers; omit SDK framework development dependencies from the deployed image.

- Give each team its own durable ingestion queue, with bounded worker rotation,
  independent failure recovery and stable optional site-based queue partitions.
- Replace per-event SQL calls with batch receipt lookup, session merging and
  transactional bulk inserts. Retain first-touch attribution and retry idempotency.
- Coalesce ingestion for up to 100ms and reuse overview totals within one report.
- Use a single-column visitor index and bounded batch lookups instead of scanning
  session history. Upgrade existing databases without resetting stored events.

### Added

- Separate low-priority per-team bot queues and diagnostic tables, excluded from
  human metrics. Add site-scoped Bot traffic reports with search and pagination;
  bounded best-effort capture and a 30-day reporting window. Manual shields and
  referrer spam remain discarded before either queue.
- Isolated 1 CPU / 896 MiB benchmark with multiple teams, distinct visitors,
  per-site persistence reconciliation, burst tests and concurrent reports.
- Experimental S3/R2 object-storage adapter with signed extensions, separately
  bounded caches, startup write checks and protection against accidental storage
  switching. Real R2 recovery and resource acceptance remain pending.

### Fixed

- Database outages no longer remove the collector from readiness or block App startup. Temporary storage errors retry with backoff; paused consumers keep accepting durable queued events within capacity.
- Bound concurrent intake independently of DuckDB throughput, returning Retry-After on overload.
- Set the Docker DuckDB buffer budget to 128MB to leave room for native allocations and the runtime.
- A failed team no longer blocks every other team's ingestion.
- Multi-domain fan-out checks every destination's capacity before atomic enqueue.
- Missing queue job data pauses the affected queue instead of skipping its head.

## [0.1.0] - 2026-10-15

First private Evumi development release. This version is not yet validated as a
complete production replacement for Plausible.

### Added

- Docker deployment with SQLite control data, BullMQ queues and bounded,
  team-isolated DuckDB analytics; externally supplied Redis and local SQLite files.
- Plausible-compatible collection and original tracker scripts, bot and spam
  filtering, domain/country/IP shields, and receipt-level transaction deduplication.
- Cookieless visitor identity by default, with optional first-party browser IDs
  shared across tabs; session attribution survives subsequent pageviews and restarts.
- Analytics overview, filters, comparisons, maps, goals, properties, funnels,
  journeys, realtime activity, and detailed page/event/session reports.
- Plausible CSV/CE migration and Google Analytics 4 OAuth import workflows;
  Google Search Console connection and SEO reports.
- `@evumi/tracker` with JavaScript, React, Next.js App/Pages, TanStack Router/Start,
  Vue and Electron entrypoints, plus dynamic route templates such as `/users/:id`.
- Read-only MCP with Better Auth browser OAuth, selected-site grants and revocation.
- Site-specific AI integration skill, downloadable in site settings, with SDK
  setup, collection verification and MCP query guidance.
- English and Chinese documentation, Evumi animal branding, and a version footer
  linked to this release.

### Fixed

- Management CORS and tenant checks remain separate from public collection.
- Bot/spam events are dropped before queueing; raw IP, user-agent and browser ID
  values are excluded from queued analytics receipts.
- Site settings retain focus and success feedback after saving.

### Distribution

- Private Docker image: `ghcr.io/evumi/evumi:0.1.0` (Linux amd64 and arm64).
- Private GitHub npm package: `@evumi/tracker@0.1.0`.
- Release assets: tracker tarball and SHA-256, image/package manifest, and a Compose
  image override pinned to the published image digest.

### Known limits

- Live Google OAuth/GA4/Search Console reconciliation, complete Plausible API and
  configuration parity, and production load/recovery acceptance remain pending.
- External MCP client interoperability still needs a real client authorization;
  protocol and permission tests do not prove every client's compatibility.
- Cookieless mode can merge visitors on a shared network with identical browser
  information. Browser IDs identify browser storage, not people or devices across origins.
