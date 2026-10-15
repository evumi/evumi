# Evumi implementation

Use `.agents/skills/evumi-design-system/SKILL.md` for UI. Keep the meme and Fluxship reference repositories unchanged. This workspace uses Bun, Elysia, TanStack Start, Better Auth, Drizzle SQLite, BullMQ and DuckDB.

The accepted scope is recorded in `docs/v1-plan.md`. `docs/progress.md` distinguishes implemented and verified behavior from pending work. Do not report the full Plausible replacement complete until its acceptance gates pass. Production deployment is separate.

Only the analytics process may open analytics databases. It uses one DuckDB instance with globally bounded memory and serializes database operations. Application routes authorize site access before forwarding queries. Never accept raw SQL or arbitrary file paths from a client.

Queue acknowledgement follows durable transaction completion. No IP addresses, user-agent strings, OAuth tokens or passwords in queue payloads or logs. Preserve legitimate repeated events; deduplicate stable receipt identities only.

Run `bun run check`, `bun test` for relevant behavior and the web production build after UI changes. Integration checks use an isolated Redis database/container and temporary data directories. Never flush a shared Redis instance.

The user explicitly chose https://plausible.io/plausible.io as the full UI and product acceptance baseline. CE is a protocol/source reference, not a feature ceiling. Implement hosted-demo functionality missing from CE, including maps, all breakdown tabs, filters/comparisons, Goals, Properties, Funnels and Explore. First update the design skill when correcting its rules. Verify real mobile/desktop/settings pages before describing UI work as done.
