---
name: evumi-deployment
description: Deploy or upgrade Evumi analytics on a user's own server with Docker Compose, Redis, SQLite volumes, optional private R2 storage, Resend, HTTPS and GeoIP. Verify real event persistence and geographic attribution while preserving existing services and data.
---

# Deploy Evumi

Use the checked-out Evumi version as the source of truth. Locate `compose.yml`,
`.env.example`, `docs/duckdb-storage.md` and `docs/publishing.md`. If this skill was
copied into another project, locate or obtain the Evumi checkout before running
commands. Do not deploy a different application merely because it shares a host.

## Establish the target

Determine the SSH destination, domain, intended release/commit, available CPU/RAM
and disk, existing containers/ports, and whether this is a fresh installation or
an upgrade. Inspect existing deployment files privately before choosing paths.
Reuse the user's supplied Redis and SQLite directory when requested. SQLite is
a local file, not a separate server; remote libSQL URLs are not supported.

Record the desired result and rollback target. Preserve unrelated services,
especially any service already using 80/443. Provision only infrastructure needed
for the chosen deployment. Use existing authorization; do not infer permission to
delete data, expose private reports or create paid services from this skill.

## Prepare the deployment

1. Pin an immutable release image from its `release-manifest.json`, or build the
   reviewed commit. Private GHCR/GitHub Packages require existing registry access.
   Read [server setup](references/server.md) for Compose, HTTPS, email and upgrades.
2. Generate independent `BETTER_AUTH_SECRET` and `INTERNAL_API_SECRET`; use a
   separate 32-byte base64 `TOKEN_ENCRYPTION_KEY` when Google integrations are
   enabled. Verify its decoded length in the active app; hex is not Base64.
   Follow the credential-key checks in [server setup](references/server.md).
   Store secrets in a protected environment file or secret manager,
   never in the repository, generated skill, logs or final response.
3. Set the final HTTPS `APP_URL`. Decide local DuckDB or experimental R2 **before**
   first ingestion. For R2 read [object storage](references/r2.md). Existing local
   analytics cannot be migrated by merely changing the storage environment.
4. Keep one analytics writer for each storage namespace. App replicas do not
   own DuckDB. Do not scale analytics replicas against the same files/R2 prefix.
5. For upgrades, prefer the health-checked app slot switch described in server setup. Keep analytics running unless its code actually changes; never promise uninterrupted queries through an unbounded single-writer migration.
6. Configure Resend with a verified sending domain if email login/registration is
   wanted. Start with `ALLOW_SIGNUP=false` unless registration was requested.
   Google integration requires its own OAuth application and site authorization;
   Resend configuration does not configure Google.
7. Decide whether country-only or city-level geography is required. Follow the
   **GeoIP and geographic reporting** section in [server setup](references/server.md)
   for the app mount, environment, proxy trust and real-event verification. Do not
   mark geographic collection ready merely because event intake returns 202.
8. If the user requests an automatically populated demo, follow **Continuously
   refreshed public demo** in [server setup](references/server.md). Keep synthetic
   journeys confined to the explicit demo fixture and verify scheduled persistence.

## Deploy and prove behavior

Check rendered Compose configuration without printing expanded secrets. Confirm
volume ownership, bounded memory, Redis persistence/noeviction, and free disk for
queue growth/import staging. On a 1 GiB host include the OS, Docker, TLS, GeoIP and
other services in the budget; benchmark container limits are not a VPS capacity
guarantee. Avoid building the entire application on a memory-constrained VPS.

Start the intended services. Verify separately:

- `/health/live`, `/health/ready` and `/health/reports`; intake readiness does not
  prove analytics queries work. Verify the actual image revision and footer
  version rather than treating the health payload as release metadata.
- HTTPS, correct JS/manifest content types, assets parsing, authentication and
  session persistence. Do not cache auth responses or replace missing assets with
  the SPA HTML response. Use the existing browser session when one is available.
- Create/use an explicitly identified validation site, load its tracker from a
  browser, then confirm the event appears in its report after queue processing.
  HTTP 202 proves acceptance only. Upgrade analytics and collector before retry-capable SDK consumers; verify a lost response/replay on a validation site counts one stable event ID. See [delivery retries](../../docs/delivery-retries.md) for buffer limits and the failure matrix. Monitor intake 5xx, OOM/restarts, queue age/blocked/failed counts, Redis persistence errors and disk space; raising a memory cap alone is not a delivery guarantee. Do not inject fake conversions into a real
  business site or label seeded events as organic traffic.
- In the site installation guide and downloaded integration skill, confirm `npm install @evumi/tracker` (or the versioned package) and `apiHost` matching the final HTTPS `APP_URL`. `domain` must identify the tracked site, not the collector. Public npm installation needs no token; keep the instance `/sdk/evumi-tracker-<version>.tgz` as a fallback. Verify the browser sends to this instance, including when a CDN or gateway fronts it.
- Private sites reject anonymous report/settings access; public sites permit
  reports but not settings or mutations. Owners retain site administration.
- When geography is requested, verify `/health/ready` reports `geolocation: "configured"`,
  a local MMDB lookup works, and a real browser visit appears in
  the country report. Verify city detail only with a city-capable database. Keep
  unknowns visible and explain first-touch attribution, approximate city centers
  and historical coverage; do not ask the tracker to collect GPS or raw IP.
- For requested email testing, confirm actual delivery as well as provider
  acceptance. Report absent DNS/provider credentials as a separate gap.
- Restart the deployed services and check saved configuration and the validation
  event remain. For R2, also complete the storage-specific checks below.

Report the domain, revision/version, services, persistence locations, passed
checks and concrete remaining gaps. Include a screenshot of the relevant live UI
when browser tooling is available. Never include secrets or promise production
capacity based only on a successful startup.
