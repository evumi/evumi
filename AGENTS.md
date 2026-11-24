# AGENTS.md

Guidance for coding agents (Claude Code, Codex and others) working in this repository. `CLAUDE.md` is a symlink to this file.

Evumi is a self-hosted, Plausible-compatible web analytics platform. It is a Bun workspace with Elysia, TanStack Start, Better Auth, Drizzle on SQLite, BullMQ on Redis, and DuckDB. PostgreSQL and ClickHouse are not used.

## Scope and status

- Accepted scope: `docs/v1-plan.md`. Release history: `CHANGELOG.md`. Verified-versus-pending evidence: `docs/progress.md` (Chinese). Do not report the full Plausible replacement complete until its acceptance gates pass. Production deployment is separate from code changes.
- https://plausible.io/plausible.io is the full UI and product acceptance baseline the user chose. Plausible CE is a protocol and source reference, not a feature ceiling. Implement hosted-demo functionality missing from CE, including maps, all breakdown tabs, filters and comparisons, Goals, Properties, Funnels and Explore.
- Keep the sibling meme and Fluxship reference repositories unchanged.

## Build, run and test

The Bun version is pinned in `package.json` (`packageManager`). Local development needs Redis 7; SQLite is a file.

| Command | What it does |
| --- | --- |
| `bun install --frozen-lockfile` | Install the workspace |
| `bun run dev` / `dev:analytics` / `dev:web` | App server, analytics process, Vite web dev server (three terminals; see README) |
| `bun run check` | Compile Paraglide messages, then `tsc --noEmit` |
| `bun run test` | Unit tests for `packages`, `apps/*` and `tests/unit` |
| `bun run test:integration` | `tests/integration` against an explicitly configured isolated fixture |
| `bun run build` | Tracker assets, SDK pack, web production build |
| `bun run sdk:verify` | Verify the packed tracker SDK |
| `bun run docs:sync` / `docs:check` | Regenerate / check the OpenAPI reference in `docs-site` after API changes |
| `bun run i18n:compile` | Compile `packages/i18n/messages/*.json` |
| `bun run bootstrap`, `bun scripts/admin.ts` | Initialize an empty installation; grant/revoke platform admin |

CI runs `bun run test` and the `@evumi/analytics-react` bundle size budget; releases also run `check`, `build` and `sdk:verify`. Run `bun run check`, `bun test` for the behavior you changed, and the web production build after UI changes. Integration checks use an isolated Redis database or container and temporary data directories. Never flush a shared Redis instance.

## Architecture

Three services: the **app** (`apps/server`, which also serves the web UI), the **analytics** process (`apps/analytics`), and **Redis**.

```text
tracker / SDK ──POST /api/event──► app ──► BullMQ (per-team queues) ──► analytics ──► team DuckDB files
                                    │                                       ▲
                    SQLite control DB (accounts, teams, sites)     authorized report queries
```

### Workspace

| Path | Role |
| --- | --- |
| `apps/server` | Elysia app. `index.ts` listens and handles shutdown; `server.ts` `createApp()` composes middleware and modules without side effects; `runtime.ts` owns SQLite, queues, workers and timers; `module/` HTTP routes per feature (auth, ingest, reports, segments, annotations, goals, funnels, settings, api-keys, stats, sites-api, imports, ce-imports, google, mcp, notifications, sdk, admin, well-known, health, web); `services/` business logic; `plugins/auth.ts` the session `auth` macro; `middleware/` CORS, JSON body, safe errors; `storage/control-replica.ts` Litestream replication |
| `apps/analytics` | The only process that opens DuckDB. Internal HTTP service authenticated by `INTERNAL_API_SECRET`; consumes ingest/import queues and answers report queries |
| `apps/web` | TanStack Start UI with SSR, served by the app. File routes in `src/routes`, feature code in `src/features` |
| `packages/db` | Drizzle schema and control-data operations on SQLite (`ControlDatabase`) |
| `packages/auth` | Better Auth server/client, organizations, email codes, TOTP two-factor gate, SDK OAuth |
| `packages/queue` | BullMQ queues: ingest, imports, GA4, bots, notifications, FIFO ordering ledger, outage handling |
| `packages/analytics` | DuckDB storage and report SQL: ingest batches, funnels, history and imports, native migration, object storage, repairs |
| `packages/shared` | Config, report contracts, writer lease (`lease.ts`), single-node ownership handoff (`handoff.ts`), storage cutover, object store, host platform detection |
| `packages/imports` | Plausible CSV/ZIP, GA4 and CE snapshot readers and spools |
| `packages/plausible-compat` | Plausible event and API compatibility |
| `packages/tracker`, `packages/tracker-assets` | Public `@evumi/tracker` SDK (React, Next.js, TanStack, Vue, Electron) and the hosted scripts around the pinned Plausible v3.2.1 tracker |
| `packages/analytics-react` | Embeddable single-site analytics components with an enforced bundle budget |
| `packages/ui`, `packages/data-table`, `packages/i18n` | Shared UI, tables, and Paraglide i18n (`messages/en.json`, `zh-CN.json`) |
| `docs-site` | Markdown/MDX docs served at `/docs` and the OpenAPI reference (`/api/openapi.json`) |
| `skills/` | Distributed skills: `evumi-integration` (SDK + MCP), `evumi-deployment` |

### Request paths

- **Collection** (`/api/event`): public, any origin without credentials. The app normalizes the event, resolves GeoIP and user-agent data, applies bot/spam shields and site exclusions, and answers 202 only after BullMQ accepts the receipt. Known bots go to a separate best-effort bot queue. See `docs/collection-and-identity.md`, `docs/ingest-recovery.md`, `docs/delivery-retries.md`.
- **Console and management** (`/api/...`): Better Auth sessions; session modules use `.guard({ auth: true })` and services still enforce team roles and site grants. Only the exact `APP_URL` origin may send credentials.
- **Stats/Sites APIs** (`/api/v2/query`, Stats v1, Sites API): scoped Bearer keys only; a browser session grants nothing here.
- **MCP** (`/api/mcp`): Streamable HTTP with Better Auth OAuth (PKCE, explicit site grants); read-only analytics plus separately authorized notification management. See `docs/mcp.md`.
- **Public sharing**: opt-in public reports (`/share/:publicSiteId`) and the Explore directory (`/sites`). See `docs/site-directory.md`.
- Reports: the app derives team/site scope from the principal, then calls the analytics process, which owns deadlines and error mapping.

### Ingestion and storage

- Each team has its own durable ingest queue and DuckDB database. Bounded workers rotate across teams and write in transactional bulk batches. A persistent FIFO ledger orders delayed retries; an unrecoverable batch pauses its consumer while later batches stay queued.
- DuckDB lives on a local volume by default, or in S3/R2 through the `duckdb_object_storage` extension (`-object-storage` image). See `docs/duckdb-storage.md`.
- Notifications (`docs/notifications.md`) run from the app: scheduled rules deliver by email, Telegram, Feishu, Bark, Honk or webhook through the notification queue.
- Imports (Plausible, GA4, CE) stage into a spool with explicit preview, publish and revoke steps.

### Deployment modes

- **Single node (default)**: one app and one analytics process share a node-local volume (control SQLite, DuckDB files, import spool).
- **Ownership handoff** (`EVUMI_HANDOFF=1`): single-writer handoff between an old and new analytics process on one volume for zero-downtime upgrades. See `docs/berth-handoff-validation.md`, `docs/rolling-deploy.md`.
- **Multi-node** (`EVUMI_OWNERSHIP=redis`, requires `DUCKDB_STORAGE=s3`): any number of app and analytics replicas; one of each holds a Redis writer lease with a monotonically increasing generation and fences itself before expiry, others forward to it. The control SQLite is streamed with Litestream to object storage. `DUCKDB_WRITER` must match the deployed protocol (`handoff-v1` / `lease-v1`) or analytics refuses to start. See `docs/multi-node.md`.
- Migrations between installations: `docs/native-online-migration.md`, `docs/online-storage-migration.md`, `docs/ce-migration.md`.

## Invariants

- Only the analytics process may open analytics databases. It uses one DuckDB instance with globally bounded memory and serializes database operations. Never add a second writer, including extra worker replicas outside the lease/handoff protocols.
- Application routes authorize site access before forwarding queries. Never accept raw SQL, arbitrary local file paths, or caller-provided tenant scope from a client.
- Queue acknowledgement follows durable transaction completion. Preserve legitimate repeated events; deduplicate stable receipt identities only.
- No IP addresses, user-agent strings, OAuth tokens or passwords in queue payloads or logs. Raw IPs and user agents are not stored.
- `/api/event`, the auth handler and raw import uploads disable automatic body parsing and read the request stream once. Do not add a global JSON parser or session guard that consumes or rejects them. Unknown `/api/` paths never fall through to a frontend page.
- Never pair a wildcard CORS origin with credentials. Public report responses never include Google credentials, member emails or API keys.
- Secrets at rest (Google clients, notification channels) are sealed with `TOKEN_ENCRYPTION_KEY`.

## Conventions

- UI: follow `.agents/skills/evumi-design-system/SKILL.md`. When correcting a design rule, update the skill first. Verify real mobile, desktop and settings pages before describing UI work as done.
- i18n: add every UI message to both `packages/i18n/messages/en.json` and `zh-CN.json`; keep API fields, domains, event names and site timezone semantics unchanged. `docs-site` stays English.
- API changes: update the runtime specification (`packages/shared/src/api-reference.ts`, `dashboard-api-reference.ts`) and run `bun run docs:sync`; `docs:check` fails on a stale `docs-site/api-reference/openapi.json`.
- Releases: bump the version and add a `CHANGELOG.md` entry; a `v*` tag publishes images, the tracker package and the GitHub Release. See `docs/publishing.md`.
- `docs/server-architecture.md` describes the module boundaries in more depth; confirm its module table against `apps/server/src/module`.
