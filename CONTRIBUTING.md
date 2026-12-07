# Contributing to Evumi

Thank you for your interest in contributing to Evumi!

## Prerequisites

- **Bun** `1.4.4` (pinned in `package.json`)
- **Redis 7** (SQLite is file-based and requires no separate database server)

## Local Setup

```sh
bun install --frozen-lockfile
cp .env.example .env
# Generate independent secrets with: openssl rand -hex 32
bun run tracker:build
bun run sdk:pack
BOOTSTRAP_EMAIL=owner@example.com BOOTSTRAP_PASSWORD='replace-with-a-long-password' BOOTSTRAP_DOMAIN=example.com bun run bootstrap
```

Run the three services in separate terminals:

```sh
bun run dev:analytics
bun run dev
APP_URL=http://localhost:3000 bun run dev:web
```

## Verification Before Opening a PR

```sh
bun run check        # Compile Paraglide i18n messages + tsc --noEmit
bun run test         # Unit tests across packages, apps, and tests/unit
bun run docs:check   # Verify docs-site/api-reference/openapi.json is in sync
bun run build        # Build tracker assets, SDK archive, and apps/web
bun run sdk:verify   # Verify packed @evumi/tracker integrity and exports
```

If you modify `@evumi/analytics-react`, also verify its bundle size budget:

```sh
bun run --cwd packages/analytics-react build && bun run --cwd packages/analytics-react size
```

## Conventions

- **i18n**: Add every new UI string to both `packages/i18n/messages/en.json` and `packages/i18n/messages/zh-CN.json`, and run `bun run i18n:compile`. Keep `docs-site` in English.
- **API changes**: Update the OpenAPI definitions in `packages/shared/src/api-reference.ts` / `dashboard-api-reference.ts` and run `bun run docs:sync`.
- **Architecture & invariants**: See `AGENTS.md` and `docs/server-architecture.md` for module boundaries, single-writer DuckDB guarantees, and security invariants.
- **Commits & PRs**: Use concise conventional commit titles (`feat:`, `fix:`, `docs:`, `chore:`) and include targeted tests for every bug fix or behavior change.
