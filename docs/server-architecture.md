# Server architecture

The application groups HTTP routes into Elysia modules and keeps business services separate from runtime resource management. Public URLs and response contracts are kept stable when moving handlers between files.

Updated 2026-11-24 for v0.2.35.

## Processes

An installation runs three services: the **app** (`apps/server`, which also serves the TanStack Start web UI), the **analytics** process (`apps/analytics`), and **Redis**. The app owns the control SQLite database (accounts, teams, sites, keys, grants, notifications). Only the analytics process opens DuckDB. It is an internal HTTP service authenticated with `INTERNAL_API_SECRET`. It consumes the ingest, import and bot queues and answers report queries.

## Entry points and ownership

- `index.ts` imports `app.ts`, which picks the deployment mode at startup:
  - default: `createRuntime`, `createApp(...).use(webModule())`, listen, then start background work;
  - `EVUMI_HANDOFF=1`: `serveWithHandoff` (`@evumi/shared/handoff`), a single-writer ownership handoff between an old and a new app on the same volume;
  - `EVUMI_OWNERSHIP=redis`: `serveWithLease` (`@evumi/shared/lease`), a Redis writer lease. The holder restores and replicates the control database with Litestream (`storage/control-replica.ts`). Every replica answers event intake itself through `intake.ts`, reading site configuration from the holder. Other requests are forwarded to the holder.
- `server.ts` exposes `createApp(options)` and composes middleware, root modules and the API module. It does not listen, open databases, or start workers.
- `runtime.ts` creates the control database and the queue clients (ingest, imports, GA4, bots, notifications). It owns the GA4 worker, the import dispatch and recovery timers, the notification scheduler and dispatcher, and optional Berth host enrollment. It closes all of them after HTTP shutdown: queue clients within a time limit, the database always and last ([details](single-writer-recovery.md)). In multi-node mode, import spools travel through object storage.
- `services/index.ts` builds the request services from explicit dependencies. There are no process-wide mutable database singletons.

The analytics process (`apps/analytics/src/index.ts`) uses the same three modes. When the host platform sets `DUCKDB_WRITER`, analytics refuses to start unless it runs that protocol (`handoff-v1` or `lease-v1`), so a misconfigured instance never becomes a second writer. See [multi-node](multi-node.md), [rolling deploy](rolling-deploy.md) and [native online migration](native-online-migration.md).

## HTTP modules

`server.ts` mounts these at the root, in order:

| Module | Responsibility |
| --- | --- |
| `health` | `/health/live`, `/health/ready` (one Redis round trip within a deadline), `/health/reports` |
| `well-known` | `/.well-known/evumi` instance identity and enrollment proofs for host platforms |
| `assets` | Tracker scripts (`/js/:name`) and the instance-hosted SDK archive (`/sdk/:name`) |
| `mcp` | `/api/mcp` Streamable HTTP MCP endpoint (Better Auth OAuth) |
| `intake-internal` | `/_evumi/intake/*`: site configuration, salts and sequences for intake replicas, authenticated with an internal token |

`module/index.ts` mounts the API under `/api` using `.use(...)`, plus `/api/openapi.json`. Each feature owns its prefix and routes:

| Module | Responsibility |
| --- | --- |
| `auth` | Better Auth handler and public signup configuration |
| `ingest` | Public Plausible `/api/event` and preflight |
| `payments` | Payment-provider revenue. Public and unparsed, like `ingest`: the provider webhook (`/payments/webhook/:provider/:id`, signature verified on the raw bytes, acknowledged after the revenue receipt is queued) and attribution tokens for the asking visitor (`/payments/attribution`, any origin, no credentials). Session routes under `/sites/:id/payments` manage a site's connection (team owners and admins). Logic in `services/payments/`: a provider-neutral core with a Stripe adapter |
| `account` | Current user, workspace, team lookup and creation, site creation, a team's two-factor requirement |
| `notifications` | Team notification channels, rules, delivery history and agent grants (`/teams/:teamId/...`) |
| `admin` | Platform administration: instance overview and email limits |
| `visibility` | Public sharing, the Explore directory, site/share access checks, Search Console SEO reports |
| `api-keys` | Scoped key creation, listing, revocation |
| `reports` | Overview, summary, detailed reports, funnels and journeys (`/sites/:id/...`) |
| `sdk`, `sdk-grants` | Audience-bound `/api/sdk/v1` report API for host platforms; consent and per-domain integration grants |
| `goals`, `funnels`, `settings` | Site configuration and member access |
| `segments` | Saved filter sets (personal and site segments); report services expand `segment` filters before querying |
| `annotations` | Chart annotations (`/sites/:id/annotations`): members read, site editors manage; the Sites API, SDK (`sites:write`) and MCP (read-only) reach the same rows |
| `boards` | Team boards (`/teams/:teamId/boards`, `/boards/:boardId`): stored widget layouts only, personal or shared with the team. Widgets read their data from the per-site report endpoints under each reader's site access; the module never queries analytics |
| `ask` | In-app AI assistant (`GET/POST /sites/:id/ask`, `GET/PUT /teams/:teamId/ai`). Session members only; the POST streams server-sent events from a bounded tool loop (`services/ai/`) that runs the MCP analytics tools in-process for that one site, under the asking member. Provider adapters (Anthropic, OpenAI-compatible) call the provider with `fetch`; the server stores no conversation. See [Ask](../docs-site/guides/ask.mdx) |
| `google` | Team Google OAuth client, Search Console and GA4 connection and import setup |
| `imports`, `ce-imports` | Streaming uploads and import lifecycle |
| `stats`, `sites-api` | Plausible-compatible Bearer APIs: Stats v2 `/v2/query`, Stats v1, Sites API `/v1/sites` |

`web` is registered last in `app.ts` to serve static assets and TanStack SSR. In handoff and lease modes it keeps previous hashed assets in a cache directory so open tabs survive a rollout. Unknown `/api/` paths never fall through to a frontend page.

## Authentication and errors

`plugins/auth.ts` provides Elysia's `auth` macro. Session-protected modules use `.guard({ auth: true })`, making the authenticated `user` available in route context. Database/service operations still enforce team roles and site grants. The guard is local to these modules; collection, health, auth, and SDK assets stay public.

When an account has two-factor authentication enabled, Better Auth creates a session only after the TOTP or backup code is verified (`packages/auth/src/two-factor.ts`). Any auth endpoint that would mint a session for such an account without an existing full session for it, including password and email-code sign-in, returns a challenge instead. The pending challenge is a short-lived signed cookie, not a session, so the `auth` macro, organization endpoints and OAuth/SDK consent all treat the browser as signed out. The twoFactor plugin is registered before the OAuth provider so that `/oauth2/authorize` resumes only from a completed sign-in; `createAuth` throws at startup if that order changes. Evumi's hooks around the plugin make each TOTP time step usable once per account (`two_factor.last_totp_step`), escalate repeated account lockouts (15 minutes, 1 hour, 24 hours; reset only by a verified code) and email the owner once per lockout, refuse code verification from a full session except to confirm enrollment, sign out other sessions when enrollment is confirmed, and keep a trusted device's original 30-day expiry. Password changes and resets, `/revoke-sessions` and `/revoke-other-sessions` forget trusted devices.

A team owner can require two-factor authentication of every member (`teams.require_two_factor`, `packages/db/src/team-security.ts`). The requirement is enforced where membership is resolved: `ControlDatabase.teamRole()` — the role of the acting, signed-in member, which every console, MCP and SDK-consent path reaches team data through — answers `403` with code `two_factor_required` for a member who has not enrolled. `teams()` still lists such a team with `locked: true`, callers that fan out into team data use `accessibleTeams()`, `reportSite()` lets the member read a public site as a visitor, and Better Auth's organization endpoints, which do not pass through `teamRole()`, are covered by `organizationGuard` (`packages/auth/src/organization-guard.ts`). `membershipRole()` reads a role without the policy, for the target of a member-management action. API keys, queued notification deliveries and schedules do not sign in: they run inside `db.asMachine()`, where membership and role are still checked but the sign-in policy is not applied. Host-platform grants are team-level and unaffected.

Stats and Sites APIs authenticate scoped Bearer keys independently. A browser session does not grant access to these public APIs. SDK routes accept only audience-bound OAuth tokens whose grant covers the requested site. MCP uses its own OAuth tokens and site grants (see [MCP](mcp.md)).

CORS and sanitized HTTP error handling are global middleware, including on nested modules. The CORS hook runs before parsing or authentication. Event collection allows all origins (including Electron `null`) with no credential permission, only POST/OPTIONS and Content-Type. Management APIs allow only the exact `APP_URL` origin, credential permission, an explicit method/header list, and `Vary: Origin`. Foreign origins are rejected before mutation; CLI/SSR requests without Origin still authenticate normally. Preflights require no session. Event and trusted-management errors retain their respective CORS headers. No wildcard origin is paired with credentials.

JSON-only routes explicitly parse malformed JSON as HTTP 400 (`middleware/json-body.ts`). Streaming routes keep their own parser. This also avoids Elysia's dynamic handler surfacing a JSON syntax error as HTTP 500.

## Service boundary

Routes parse transport parameters and call services:

- `services/ingest.ts` normalizes events, obtains temporary GeoIP/dimension data, checks site exclusions, and enqueues receipts. Bot, spam and traffic classification live in `bot-rules.ts`, `traffic-filter.ts`, `ua-classifier.ts` and `browser.ts`.
- `services/reports.ts` derives trusted team/site scope before calling the analytics process. `public-reports.ts` and `report-principal.ts` do the same for public shares and SDK/MCP principals. The analytics client (`analytics.ts`) owns internal authorization, deadlines, cancellation and upstream error mapping.
- `services/mcp*.ts` implement the MCP tools on the same report services.
- `services/mcp-analytics-tools.ts` registers the read-only analytics tools once; the MCP endpoint and the in-app assistant (`services/ai/tools.ts`) both use it, each supplying its own site authorization.
- `services/notification-*.ts`: rules, schedules and the engine, plus email rendering and delivery providers (email, Telegram, Feishu, Bark, Honk, webhook) over a pinned public-only transport. Credentials are sealed with `TOKEN_ENCRYPTION_KEY` (`sealed-credentials.ts`).
- `services/sdk-grants.ts` and `host-enrollment.ts` handle host-platform (Berth) integration.
- Google, GA4, history and CE imports keep their checkpoint/retry implementations in `services/`.

The auth handler, `/api/event`, and raw import upload routes disable automatic body parsing. Their services consume the original request stream exactly once. Do not add a global JSON parser or session guard that consumes or rejects these endpoints.

DuckDB access remains in the analytics process. Control data operations remain in `@evumi/db`; HTTP modules must never accept raw SQL, arbitrary local file paths, or caller-provided tenant scope as trusted data.

## Validation

`bun run check` checks all modules. `bun run test` includes service tests and application-level tests for session isolation, Bearer and SDK authorization, global origin/error handling, report scope, intake replicas, readiness and raw uploads. `tests/integration/http.test.ts` runs against an explicitly selected local fixture for full auth, collection, report, goal, and API flows. Redis and real Google/CE integration checks remain separate gates.
