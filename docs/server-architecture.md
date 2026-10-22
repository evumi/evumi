# Server architecture

The application groups HTTP routes into Elysia modules and keeps business services separate from runtime resource management. Public URLs and response contracts are kept stable when moving handlers between files.

## Entry points and ownership

- `index.ts` starts the HTTP listener, starts background work, and handles process shutdown.
- `server.ts` exposes `createApp(options)` and composes middleware, health/assets, and the API module. It does not listen, open databases, or start workers.
- `runtime.ts` creates SQLite and queue clients, owns the GA4 worker and import dispatch/recovery timer, and closes them after HTTP shutdown.
- `services/index.ts` builds the request services from explicit dependencies. There are no process-wide mutable database singletons.

## HTTP modules

`module/index.ts` mounts the API modules under `/api` using `.use(...)`. Each feature owns its prefix and routes:

| Module | Responsibility |
| --- | --- |
| `auth` | Better Auth handler and public signup configuration |
| `ingest` | Public Plausible event and preflight endpoints |
| `account` | Current user, team creation, site creation |
| `api-keys` | Scoped key creation, listing, revocation |
| `reports` | Overview, summary, detailed reports, funnels and journeys |
| `goals`, `funnels`, `settings` | Site configuration and member access |
| `google` | Search Console, GA4 OAuth and import setup |
| `imports`, `ce-imports` | Streaming uploads and import lifecycle |
| `stats`, `sites-api` | Plausible-compatible Bearer APIs |

`health` and `assets` are mounted at the root. `web` is registered last in `index.ts` to serve static assets and TanStack SSR; unknown `/api/` paths never fall through to a frontend page.

## Authentication and errors

`plugins/auth.ts` provides Elysia's `auth` macro. Session-protected modules use `.guard({ auth: true })`, making the authenticated `user` available in route context. Database/service operations still enforce team roles and site grants. The guard is local to these modules; collection, health, auth, and SDK assets stay public.

Stats and Sites APIs authenticate scoped Bearer keys independently. A browser session does not grant access to these public APIs. CORS and sanitized HTTP error handling are global middleware, including on nested modules. The CORS hook runs before parsing or authentication. Event collection allows all origins (including Electron `null`) with no credential permission, only POST/OPTIONS and Content-Type. Management APIs allow only the exact `APP_URL` origin, credential permission, an explicit method/header list, and `Vary: Origin`. Foreign origins are rejected before mutation; CLI/SSR requests without Origin still authenticate normally. Preflights require no session. Event and trusted-management errors retain their respective CORS headers. No wildcard origin is paired with credentials.

JSON-only routes explicitly parse malformed JSON as HTTP 400. Streaming routes keep their own parser. This also avoids Elysia's dynamic handler surfacing a JSON syntax error as HTTP 500.

## Service boundary

Routes parse transport parameters and call services. `services/ingest.ts` normalizes events, obtains temporary GeoIP/dimension data, checks site exclusions, and enqueues receipts. `services/reports.ts` derives trusted team/site scope before calling the analytics process. The analytics client owns internal authorization, deadlines, and upstream error mapping. Google, GA4, history, and CE imports retain their checkpoint/retry implementations in `services/`.

The auth handler, `/api/event`, and raw import upload routes disable automatic body parsing. Their services consume the original request stream exactly once. Do not add a global JSON parser or session guard that consumes or rejects these endpoints.

DuckDB access remains in the analytics process. Control data operations remain in `@evumi/db`; HTTP modules must never accept raw SQL, arbitrary local file paths, or caller-provided tenant scope as trusted data.

## Validation

`bun run check` checks all modules. `bun run test` includes service tests and application-level tests for session isolation, Bearer authorization, global origin/error handling, report scope, and raw uploads. `tests/integration/http.test.ts` runs against an explicitly selected local fixture for full auth, collection, report, goal, and API flows. Redis and real Google/CE integration checks remain separate gates.
