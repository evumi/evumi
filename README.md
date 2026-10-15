<img src="apps/web/public/brand/evumi-icon.png" width="72" height="72" alt="Evumi otter logo" />

# Evumi Analytics

**English** · [简体中文](README.zh-CN.md)

Lightweight, self-hosted web analytics built on DuckDB. Evumi accepts Plausible events, isolates analytics by team, and combines a familiar dashboard with funnels, journeys, realtime activity, and detailed reports.

Built with Bun workspaces, Elysia, TanStack Start, SQLite, BullMQ, and DuckDB. The application does not require PostgreSQL or ClickHouse.

**Under development.** Production replacement of Plausible is not yet validated. See the [implementation plan](docs/v1-plan.md) and [verification log](docs/progress.md) for completed work and remaining gaps; these detailed documents are currently in Chinese.

## Features

- Plausible-compatible `/api/event` ingestion and original tracker script variants.
- Team and site access, scoped API keys, goals, custom properties, and site settings.
- Cookieless collection by default, optional browser identity, known-bot/spam shields, and transactional receipt deduplication.
- Read-only MCP tools with Better Auth browser OAuth and explicit site grants.
- A downloadable, site-specific AI skill for SDK integration and querying analytics through MCP.
- Traffic, pages, locations, devices, comparisons, filters, funnels, and journey exploration.
- Detailed page, event, session, and realtime views; Google Search Console integration for SEO reports.
- Plausible CSV/ZIP history imports, GA4 OAuth import workflows, and CE snapshot migration tooling.
- One tracker SDK with React, Next.js, TanStack Router/Start, Vue, and Electron entry points. Dynamic routes such as `/users/:id` share one report path.
- Docker deployment with an existing Redis instance or an optional Compose-managed Redis. SQLite can use an existing local file or mounted directory.

The repository is private at [evumi/evumi](https://github.com/evumi/evumi). The SDK is `@evumi/tracker`; [publishing and authenticated installation](docs/publishing.md) use GitHub Packages, not npmjs.org.

## Releases

Ordinary branch and PR commits run unit tests only. A `v*` tag publishes the versioned Docker image (Linux amd64/arm64), tracker package, checksums, a digest-pinned Compose override and GitHub Release notes from [CHANGELOG.md](CHANGELOG.md). The application footer shows its version and links to that release. See [publishing](docs/publishing.md) for the version/tag procedure and private registry access.

## Architecture

```text
Browser / tracker
       │ POST /api/event
       ▼
Elysia app ───── SQLite: accounts, teams, site configuration
       │
       ▼
BullMQ / Redis ──► Analytics process ──► Team DuckDB files
       ▲                    ▲
       └─ Background jobs   └─ Authorized report queries
```

Only the analytics process opens DuckDB files. It serializes database operations and applies shared memory and attachment limits. The app checks site access before forwarding reports. Imports use a shared staging directory and explicit preview/publish steps.

The server follows the Fluxship module structure:

```text
apps/server/src/
  index.ts       # Listen, start workers, handle shutdown
  server.ts      # Compose middleware and Elysia modules
  runtime.ts     # Own databases, queues, workers, and timers
  module/        # HTTP routes grouped by feature
  services/      # Ingestion, reporting, Google, imports, GeoIP
  plugins/       # Reusable session authentication
  middleware/   # Origin checks and safe error responses
```

See [collection and identity](docs/collection-and-identity.md), [MCP OAuth](docs/mcp.md), and [server architecture](docs/server-architecture.md) for module boundaries, authentication, and testing.

## Local development

Requires **Bun 1.3.14** and **Redis 7**. SQLite is a file database, so there is no separate SQLite service to run.

```sh
bun install --frozen-lockfile
cp .env.example .env
# Generate separate BETTER_AUTH_SECRET and INTERNAL_API_SECRET values:
# openssl rand -hex 32
# Configure SQLITE_PATH, REDIS_URL, and APP_URL in .env.
bun run tracker:build
bun run sdk:pack
BOOTSTRAP_EMAIL=owner@example.com BOOTSTRAP_PASSWORD='replace-with-a-long-password' BOOTSTRAP_DOMAIN=example.com bun run bootstrap
bun run dev:analytics
# Second terminal:
bun run dev
# Third terminal; set APP_URL=http://localhost:3000 for web development:
bun run dev:web
```

After `bun run build`, `bun run dev` serves both the compiled web app and API at `http://localhost:8787` by default.

## Docker Compose

Set `APP_URL` and two independent random secrets in `.env` first. When using Compose Redis, remove the example `REDIS_URL` to use the service default. Container-to-container connections must use the service hostname, not `localhost`.

```sh
# Include Redis when you do not already have an instance:
docker compose --profile local-redis up --build -d
# Or configure REDIS_URL=redis://... / rediss://... and use your own Redis:
docker compose up --build -d
# Initialize an empty installation once:
docker compose exec -e BOOTSTRAP_EMAIL=owner@example.com -e BOOTSTRAP_PASSWORD='replace-with-a-long-password' -e BOOTSTRAP_DOMAIN=example.com app bun run bootstrap
```

The default binding is localhost port 8787. Use a reverse proxy for HTTPS. Enable `TRUST_PROXY=true` only when that proxy overwrites `X-Forwarded-For`.

Set `SQLITE_DATA_DIR` to an existing host directory containing `control.sqlite`, or use `SQLITE_PATH` outside Docker. Mount analytics storage with `ANALYTICS_DATA_DIR`; container user `bun` needs write access. Remote libSQL URLs are not currently supported.

Run **one analytics replica** for each storage directory. Backups must consistently capture SQLite, the team DuckDB files, and Redis; copying live database files is not a consistent backup. Automated backup/restore acceptance is still pending.

## Tracking

For an AI coding assistant, open **Site settings → AI integration**, download `SKILL.md`, and save it as `.agents/skills/evumi-integration/SKILL.md` in your project (or `.claude/skills/evumi-integration/SKILL.md` for Claude Code). The file includes current site settings, framework examples, verification steps, and MCP OAuth/query guidance without credentials. The [reusable source skill](skills/evumi-integration/SKILL.md) is also in this repository. Downloading the skill does not authorize an MCP client; complete browser OAuth separately.

```html
<script defer data-domain="example.com" src="https://analytics.example.com/js/script.js"></script>
```

The original Plausible tracker is pinned to v3.2.1 in `packages/tracker-assets/vendor`, SHA-256 verified, and distributed with its MIT license. Feature combinations such as `script.outbound-links.tagged-events.js` and `plausible.*.js` aliases are supported. Newer site-generated script URLs are not yet supported.

`/api/event` accepts JSON and `text/plain`, returning 202 after BullMQ accepts the event. Stable receipt/batch identities deduplicate retries while preserving genuine repeated events. Redis should use AOF and `noeviction`; `appendfsync everysec` does not guarantee zero loss after a sudden power failure.

A persistent FIFO ledger orders delayed retries and stalled-job recovery. Exhausted retries pause intake to prevent later batches overtaking a failed batch. See [ingestion recovery](docs/ingest-recovery.md) before upgrading an older development queue.

The site installation guide includes HTML, JavaScript, React, Next.js App/Pages Router, TanStack Router/Start, Vue, Electron, and HTTP examples. Frameworks share `@evumi/tracker`, including explicit route templates such as `:id`. The self-hosted download is `/sdk/evumi-tracker-0.1.0.tgz`. See the [SDK guide](packages/tracker/README.md).

## APIs and imports

Create revocable team or site-scoped API keys from the account menu. Stats v2 (`/api/v2/query`) and the four Stats v1 GET endpoints use Bearer tokens. Management keys can create/update sites, goals, and properties. Compatibility remains partial; see [Stats v2](docs/stats-api.md), [Stats v1](docs/stats-api-v1.md), and [Sites API](docs/sites-api.md).

Plausible history imports accept standard ZIP, CSV, and CSV.gz files with chunked validation, preview, publishing, and revocation. Compatible historical totals feed the overview, trends, breakdowns, and goals. GA4 supports OAuth, resource selection, daily pagination, retry/resume, and quality previews. Actual Google authorization and source reconciliation still require verification. See [Plausible imports](docs/plausible-imports.md) and [GA4 imports](docs/ga4-imports.md).

`bun run ce:migrate` exports CE events, valid sessions, and configuration into a frozen, resumable snapshot. Target import supports staging, reconciliation, atomic publishing, revocation, and selected configuration changes. Complete permission mapping and real-source reconciliation remain pending. See [CE migration](docs/ce-migration.md).

## Validation

```sh
bun run check
bun run test
bun run test:integration
bun run build
bun run sdk:verify
```

Integration tests require an explicitly configured isolated fixture. Configured memory limits are not performance results. Production cutover still requires sustained load testing, Plausible metric reconciliation, real Google import validation, and failure/restore testing.
