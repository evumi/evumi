<p align="center"><img src="apps/web/public/brand/evumi-icon.png" width="72" height="72" alt="Evumi otter logo" /></p>

# Evumi Analytics

**English** · [简体中文](README.zh-CN.md) · [evumi.dev](https://evumi.dev)

Evumi is a lightweight, self-hosted, open-source (MIT) web analytics platform built on DuckDB, with traffic reports, realtime visitors, revenue attribution, conversion funnels, cohort retention, and journey exploration. It accepts Plausible events and isolates analytics by team.

<p align="center"><img src="docs/brand/social-preview.png" alt="Evumi — Self-hosted web analytics built on DuckDB" width="100%" /></p>

Built with Bun workspaces, Elysia, TanStack Start, SQLite, BullMQ, and DuckDB. The application does not require PostgreSQL or ClickHouse.

**Under active development.** Self-hosted releases are available; full V1 functionality and production acceptance remain in progress. See the [implementation plan](docs/v1-plan.md) and [verification log](docs/progress.md) for completed work and remaining gaps; these detailed documents are currently in Chinese.

## Features

- Plausible-compatible `/api/event` ingestion and original tracker script variants.
- Team and site access, scoped API keys, goals, custom properties, and site settings.
- Cookieless collection by default, optional browser identity, known-bot/spam shields, and transactional receipt deduplication.
- Separate low-priority bot diagnostics under **More → Bot traffic**, with search and pagination; excluded from human metrics.
- Read-only MCP tools with Better Auth browser OAuth and explicit site grants.
- A downloadable, site-specific AI skill for SDK integration and querying analytics through MCP.
- Traffic, pages, locations, devices, comparisons, filters, revenue attribution, single/cross-session funnels, cohort retention, and journey exploration.
- Dedicated `AI Assistants` channel and AI crawler diagnostics under **More → Bot traffic**, with search and category filtering.
- Multi-link sharing (passwords, locked periods/segments, iframe embeds), Explore directory, and team-wide multi-site rollups.
- Detailed page, event, session, and realtime views; Google Search Console integration for SEO reports; scheduled reports & alerts via Email (Resend/SMTP), Slack, Discord, Telegram, Feishu, Bark, Honk, and webhooks.
- Site deletion, automated data retention policies, full Plausible-compatible CSV/ZIP & raw event export, Plausible CSV/ZIP imports, GA4 OAuth imports, and CE snapshot migration tooling.
- One tracker SDK (`@evumi/tracker`) with React, Next.js, TanStack Router/Start, Vue, Electron, Web Vitals, and Server SDK entry points. Dynamic routes such as `/users/:id` share one report path.
- Docker deployment with an existing Redis instance or an optional Compose-managed Redis. SQLite can use an existing local file or mounted directory.

Source code is licensed under MIT at [evumi/evumi](https://github.com/evumi/evumi) (see [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)). Install the SDK from public npm with `npm install @evumi/tracker`; a GitHub Packages mirror and instance-hosted archive are also available. See [publishing and installation](docs/publishing.md).

## Releases

Ordinary branch and PR commits run unit tests only. A `v*` tag publishes the versioned Docker image (Linux amd64/arm64), tracker package, checksums, a digest-pinned Compose override and GitHub Release notes from [CHANGELOG.md](CHANGELOG.md). The application footer shows its version and links to that release. See [publishing](docs/publishing.md) for the version/tag procedure and registry details.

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

Each team has a separate durable ingestion queue and DuckDB database. Bounded workers rotate across teams; ingestion uses bulk queries and transactional batch writes. [Storage architecture and experimental S3/R2 configuration](docs/duckdb-storage.md).

Only the analytics process opens DuckDB files. It serializes database operations and applies shared memory and attachment limits. The app checks site access before forwarding reports. Imports use a shared staging directory and explicit preview/publish steps.

The server separates HTTP routes, business services, and runtime resources:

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

## Authentication and report visibility

Sessions, organizations and MCP OAuth use Better Auth. Configure `RESEND_API_KEY`
and `EMAIL_FROM` (a sender on a verified Resend domain) to enable six-digit email
codes. Set `ALLOW_SIGNUP=true` to allow verified-email registration. Codes expire
in ten minutes; existing password accounts can still sign in. Email provider
failures are returned to the form. The bootstrap command can initialize an empty
installation even when email is configured.

Sites are private by default. An organization administrator can enable sharing
under **Site settings → Public settings**; anonymous visitors can then read the
allowed reports, but cannot access settings or change data. **Publish to Explore**
is a separate opt-in that lists the site in `/sites` for everyone. Signed-in users
default to `/:teamSlug/sites`, including their authorized private sites; unlisted
shares use `/share/:publicSiteId`. See [site directory and migration details](docs/site-directory.md).
Viewer and guest permissions remain
server-enforced. Google credentials, member email addresses and API keys are never
included in public report responses.

To measure this dashboard itself, create a separate private site for its hostname
and set `SELF_TRACKING_DOMAIN` to that hostname. Self-tracking uses the public SDK,
replaces tenant paths with `/:domain`, and omits queries and referrer URLs.

Embedded browser detection recognizes explicit WeChat, WeCom, QQ, Alipay, Weibo,
DingTalk, Douyin and other application markers before browser-engine tokens.
Browsers that hide their identity cannot be distinguished reliably. Historical
records cannot be reclassified because raw user agents are not retained.

## Local development

Requires **Bun 1.4.4** and **Redis 7**. SQLite is a file database, so there is no separate SQLite service to run.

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

For application upgrades on host Nginx, use the [rolling deployment runner](docs/rolling-deploy.md) to health-check a second app before switching traffic.

Verify [collector clock health](docs/clock-health.md) when provisioning or rebooting
a server; clock skew changes event timestamps and hourly reports.

For AI-assisted deployment to your own server, use
[skills/evumi-deployment/SKILL.md](skills/evumi-deployment/SKILL.md). It covers
Docker, existing Redis/SQLite, private R2 storage, Resend, GeoIP setup, HTTPS, verification and
upgrades. Copy the entire `skills/evumi-deployment` directory to
`.agents/skills/evumi-deployment` (or `.claude/skills/evumi-deployment`) in your
working project. Then ask: **“Use $evumi-deployment to deploy Evumi to my server
at analytics.example.com, with my existing Redis, private R2 bucket and Resend
sending domain. Preserve existing services.”** Supply the target server and
credentials through your normal private access mechanism, not the skill file.

For a public demonstration, [continuous demo data](docs/demo-data.md) describes
the small scheduled generator, resource limits and retry-safe queue submission.
It only populates the explicitly marked `demo.evumi.test` fixture.

Set `APP_URL` and two independent random secrets in `.env` first. When using Compose Redis, remove the example `REDIS_URL` to use the service default. Container-to-container connections must use the service hostname, not `localhost`.

```sh
# Include Redis when you do not already have an instance:
docker compose --profile local-redis up --build -d
# Or configure REDIS_URL=redis://... / rediss://... and use your own Redis:
docker compose up --build -d
# Initialize an empty installation once:
docker compose exec -e BOOTSTRAP_EMAIL=owner@example.com -e BOOTSTRAP_PASSWORD='replace-with-a-long-password' -e BOOTSTRAP_DOMAIN=example.com app bun run bootstrap
```

The default binding is localhost port 8787. Use a reverse proxy for HTTPS. Enable `TRUST_PROXY=true` only when that proxy overwrites `X-Forwarded-For`. `TRUSTED_PROXIES` (IPs, CIDRs, `loopback`, `private`, `cloudflare`) instead limits forwarding and location headers to the listed proxies, taking the rightmost untrusted `X-Forwarded-For` hop (or `CF-Connecting-IP` at a Cloudflare hop) for collection and rate limits; it does not replace locking the origin to your edge. Visitor location comes from a local MMDB (`IP_GEOLOCATION_DB`) and, optionally, from a trusted edge's location headers (`GEO_HEADERS=berth,cloudflare,vercel,cloudfront`); see [geolocation](docs/geolocation.md).

Set `SQLITE_DATA_DIR` to an existing host directory containing `control.sqlite`, or use `SQLITE_PATH` outside Docker. Mount analytics storage with `ANALYTICS_DATA_DIR`; container user `bun` needs write access. Remote libSQL URLs are not currently supported.

Run **one analytics replica** for each storage directory. Backups must consistently capture SQLite, the team DuckDB files, and Redis; copying live database files is not a consistent backup. Automated backup/restore acceptance is still pending.

## Tracking

For an AI coding assistant, open **Site settings → AI integration**, download `SKILL.md`, and save it as `.agents/skills/evumi-integration/SKILL.md` in your project (or `.claude/skills/evumi-integration/SKILL.md` for Claude Code). The file includes current site settings, framework examples, verification steps, and MCP OAuth/query guidance without credentials. It also explains geographic attribution, country/region/city display, unknown locations, realtime windows, and geographic MCP queries. The [reusable source skill](skills/evumi-integration/SKILL.md) is also in this repository. Downloading the skill does not authorize an MCP client; complete browser OAuth separately.

```html
<script defer data-domain="example.com" src="https://analytics.example.com/js/script.js"></script>
```

The original Plausible tracker is pinned to v3.2.1 in `packages/tracker-assets/vendor`, SHA-256 verified, and distributed with its MIT license. Feature combinations such as `script.outbound-links.tagged-events.js` and `plausible.*.js` aliases are supported. Newer site-generated script URLs are not yet supported.

`/api/event` accepts JSON and `text/plain`. Normal events receive 202 without a dropped header only after BullMQ accepts them. Known bots receive a dropped header and are captured separately on a best-effort basis; manual shields and spam are discarded. Stable receipt/batch identities deduplicate retries while preserving genuine repeated events. Redis should use AOF and `noeviction`; `appendfsync everysec` does not guarantee zero loss after a sudden power failure.

A persistent FIFO ledger orders delayed retries and stalled-job recovery. Temporary storage outages retry with backoff while intake keeps buffering. An unrecoverable batch pauses its consumer; later batches remain queued in order. Capacity exhaustion or a damaged ledger rejects intake explicitly. See [ingestion recovery](docs/ingest-recovery.md) before upgrading an older development queue.

The site installation guide includes HTML, JavaScript, React, Next.js App/Pages Router, TanStack Router/Start, Vue, Electron, and HTTP examples. Frameworks share `@evumi/tracker`, including explicit route templates such as `:id`. Install from public npm with `npm install @evumi/tracker`. Set `apiHost` to your own Evumi origin and `domain` to the tracked site; all adapters support self-hosting. The instance-hosted `/sdk/evumi-tracker-<version>.tgz` and GitHub Packages mirror remain available. See the [SDK guide](packages/tracker/README.md).

## APIs and imports

Create revocable team or site-scoped API keys from the account menu. Stats v2 (`/api/v2/query`) and the four Stats v1 GET endpoints use Bearer tokens. Management keys can create/update sites, goals, and properties. Compatibility remains partial; see [Stats v2](docs/stats-api.md), [Stats v1](docs/stats-api-v1.md), and [Sites API](docs/sites-api.md).

Plausible history imports accept standard ZIP, CSV, and CSV.gz files with chunked validation, preview, publishing, and revocation. Compatible historical totals feed the overview, trends, breakdowns, and goals. GA4 supports OAuth, resource selection, daily pagination, retry/resume, and quality previews. Actual Google authorization and source reconciliation still require verification. See [Plausible imports](docs/plausible-imports.md) and [GA4 imports](docs/ga4-imports.md).

`bun run ce:migrate` exports CE events, valid sessions, and configuration into a frozen, resumable snapshot. Target import supports staging, reconciliation, atomic publishing, revocation, and selected configuration changes. Complete permission mapping and real-source reconciliation remain pending. See [CE migration](docs/ce-migration.md).

## Measured capacity

The current unreleased checkout was tested on Linux arm64 in OrbStack with all three containers pinned to one CPU, a combined **1 CPU quota / 896 MiB memory limit**, and swap disabled. This is not a physical 1 GiB VPS. The OS, Docker, TLS and load generator are outside this budget; no GeoIP database was loaded.

| Workload | Duration | Accepted and persisted | Ingest P95 | Drain after sending |
| --- | --- | --- | --- | --- |
| 100 events/s | 5 min | 30,000 / 30,000 | 143 ms | 1.42 s |
| 25 events/s + continuous reports | 3 min | 4,500 / 4,500 | 115 ms | 0.61 s |

The sustained runs used **three teams, six sites and distinct simulated visitors**, starting with 275,715 stored events. All sites reconciled exactly, with no rejected events, OOM or container restarts. The mixed run completed 1,393 reports (7.74/s), report P95 204 ms; sampled total container memory peaked at 587 MiB. These are verified operating points, **not an established maximum or a promise of 10,000 events/s**. Higher cardinality, larger history, imports and different hardware can change capacity. This does not describe the published v0.1.0 image.

With analytics stopped, a separate test buffered **10,000 / 10,000 events** in Redis, restarted the collector while the database remained offline, and persisted all events after recovery in **4.49 s**. Sending took 146.82 s at up to 256 concurrent requests (ingest P95 5.42 s). This verifies bounded outage buffering, not instant acceptance of 10,000 or one million requests. Redis memory is finite.

### DuckDB storage micro-benchmark

In-process DuckDB 1.5.6 with the analytics process's limits (1 thread, 256MB) on synthetic rows, run on Apple Silicon (darwin arm64). No HTTP, queue or container limits are involved, so these are not capacity results. Evidence: [2026-11-12-duckdb-storage.json](benchmarks/results/2026-11-12-duckdb-storage.json).

| Events table | With `id` primary key | Without (current) |
| --- | --- | --- |
| 1M events: file / memory after writes | 203 MB / 107 MB | 59 MB / 9.4 MB |
| 1M events: 128-event batch incl. dedupe, p50 / p95 | 1.52 / 2.20 ms | 2.32 / 2.59 ms |
| 3M events | First batch fails: out of memory | 177 MB / 10 MB, 2.18 ms p50 |

Without the key, deduplication scans only the ±10 minute receipt window. Its cost grows with events inside that window (about 120,000 here, one every 10 ms), so it is slightly slower per batch than an index lookup but no longer bounded by memory. An existing keyed 3M-event table is rebuilt in 2.1 s at 256MB; DuckDB keeps the file at its high-water size (694 → 509 MB) and reuses the free blocks.

| Daily buckets, America/New_York, 3M events | Per-row `timezone()` | Inlined offsets |
| --- | --- | --- |
| Bucketing only | 484 ms | 127 ms |
| 365-day series with unique visitors | 377 ms | 201 ms |
| 30-day series with unique visitors | 61 ms | 47 ms |

Both bucket forms return identical rows. Reproduce with `bun run packages/analytics/benchmarks/storage.ts`.

See [methodology, resource limits, evidence and reproduction](benchmarks/README.md).

## Validation

```sh
bun run check
bun run test
bun run test:integration
bun run build
bun run sdk:verify
```

Integration tests require an explicitly configured isolated fixture. Configured memory limits are not performance results. Production cutover still requires sustained load testing, Plausible metric reconciliation, real Google import validation, and failure/restore testing.

## Documentation and account settings

The [Markdown documentation](docs-site/README.md) is included at `/docs` on every Evumi deployment. Edit the MDX guide files and deploy the application to update it. API reference pages and `/api/openapi.json` use the same specification; run `bun run docs:sync` after API changes. The same source supports an optional separate Mintlify preview with `npm --prefix docs-site ci` and `bun run docs:dev`.

Team owners/admins can update name/logo, manage members, create email-bound invitation links, and configure a team's Google OAuth client in **Team settings**. Site SEO/GA4 authorization reuses that client. Secrets are encrypted by `TOKEN_ENCRYPTION_KEY`; changing the client ID requires reconnecting site grants. Instance Google environment variables remain a fallback for unconfigured teams. Personal settings support profile and password changes and optional two-factor authentication: an authenticator app (TOTP) with single-use codes, one-time backup codes and an optional 30-day trusted device, required after both password and email-code sign-in, with escalating lockouts and an owner email after repeated wrong codes ([guide](docs-site/guides/two-factor.mdx)).

Platform administration is separate from team ownership. Bootstrap grants the first owner this role; for an existing account run `bun scripts/admin.ts grant owner@example.com` on the server (`status` and `revoke` are also available). For a user who lost both their authenticator and backup codes, `bun scripts/admin.ts disable-2fa user@example.com` removes their two-factor authentication, signs them out everywhere and revokes their MCP/SDK OAuth tokens. The administrator page lists users, teams and sites without bypassing private report permissions.

### Console language and UI development

The console supports English and Simplified Chinese. Choose **Account → Language** (or the language button on sign-in/public pages). A first-party `evumi-locale` cookie remembers the choice without changing dashboard URLs. Counts of 5,000 or more use `k` notation; exports and API responses retain exact numbers.

UI translations live in [`packages/i18n/messages`](packages/i18n/messages), compiled by Paraglide JS. Run `bun run i18n:compile` after editing messages; the web build and `bun run check`/`bun run test` also compile them. Server rendering isolates locale per request. Add messages to both catalogs and keep API fields, domains, event names and site timezone semantics unchanged. The API documentation in `docs-site` remains English.

Team settings has separate General, Members and Integrations pages. On mobile these are shown as top navigation tabs; membership roles and all writes remain enforced by Better Auth on the server.

Full English documentation is bundled with Evumi at `/docs`, including guides, API parameters, request examples, and errors. Edit `docs-site/*.mdx` and `docs-site/guides/*.mdx` to update the Markdown source; no separate docs deployment is required. Account settings now share a Profile / Security / API keys navigation, with Oreo avatars saved to your profile.
