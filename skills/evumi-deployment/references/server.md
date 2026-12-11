# Server deployment and upgrades

Read the target version's Compose files first; preserve its actual environment
names and mounts. The examples below assume a fresh checkout and a protected
`.env` prepared for that server.

## Storage and Redis

Before enabling collection, compare the host's UTC clock with independent time
sources and verify its UTC hardware clock after reboot. Prefer NTP. If UDP/123 is
unavailable, see [Collector clock health](../../../docs/clock-health.md) for the
guarded HTTPS fallback, systemd timer, failure checks, and audited historical
repair boundaries. A timezone setting does not correct a slow clock; never shift
all historical data by a newly measured offset.

- `SQLITE_DATA_DIR=/opt/evumi/data/control` mounts the directory containing
  `control.sqlite`; outside Docker use `SQLITE_PATH` for the file itself.
- `ANALYTICS_DATA_DIR` and `IMPORTS_DATA_DIR` mount persistent host directories.
  The app writes import staging; analytics reads it. Make directories writable by
  the image's `bun` user using its verified UID/GID. Never recursively chown an
  unrelated existing directory.
- For Compose Redis, set `REDIS_URL=redis://redis:6379/0` and enable the
  `local-redis` profile. `.env.example` uses localhost for non-Docker development;
  localhost inside the app container is not the Redis container.
- For external Redis, set its `redis://` or `rediss://` URL and omit the profile.
  Use a dedicated database/namespace, persistence, and `noeviction`. Never flush
  an existing shared instance. Memory/disk capacity bounds the durable backlog.

Fresh source build:

```sh
docker compose --profile local-redis up -d --build
```

Published release (fetch `compose.release.yml` from the matching GitHub Release):

```sh
docker compose -f compose.yml -f compose.release.yml --profile local-redis up -d --no-build
```

For external Redis remove `--profile local-redis`. Keep release files paired with
the matching source version. Validate the merged config privately first. The
repository's `compose.1c1g.yml` is a benchmark constraint, not a universal
production preset; it leaves only part of 1 GiB for the operating system.

## HTTPS and authentication

Expose only the app through the existing reverse proxy. Keep analytics and Redis
on an internal network/loopback. For the host-based Nginx example:

```nginx
location / {
    proxy_pass http://127.0.0.1:8787;
    proxy_http_version 1.1;
    proxy_set_header Connection "";
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header X-Request-ID $request_id;
}
```

Event collection reads the visitor address like Plausible: `X-Plausible-IP`, `CF-Connecting-IP`, `B-Forwarded-For`, the first `X-Forwarded-For` entry, `Forwarded`, then the socket. Behind Cloudflare, `CF-Connecting-IP` passes through nginx unchanged, so `TRUST_PROXY` is not needed for visitor counts; it only governs authentication rate limits. `X-Request-ID` lets the app's intake log line be joined to the nginx access log.

For an outer CDN/proxy, configure trusted real-IP handling before relying on
`$remote_addr`. `TRUST_PROXY=true` is valid only when clients cannot bypass that
proxy and it overwrites forwarded headers. Do not trust arbitrary client XFF.

`TRUSTED_PROXIES` is the precise alternative: comma-separated IPs and CIDRs
(IPv4/IPv6; IPv4-mapped IPv6 is treated as IPv4; IPv6 zone IDs are rejected) plus
`loopback`, `private` (RFC 1918, 100.64.0.0/10, fc00::/7; link-local is not
included) and `cloudflare` (Cloudflare's published ranges, bundled). Invalid
entries fail startup; empty keeps the behavior above. When set, forwarding headers
count only if the socket peer is listed, and the chain is walked from the peer
towards the visitor, for both event collection and authentication rate limits
(`TRUST_PROXY` is then ignored):

- `X-Forwarded-For` is walked from the right; the first unlisted hop is the
  visitor. Collection then tries the same walk over `Forwarded`, and without an
  unlisted hop takes the farthest listed one (an intranet visitor), then the peer.
  With `GEO_HEADERS=berth`, `X-Berth-Client-IP` comes first.
- At a listed hop in Cloudflare's ranges (the peer itself or an XFF entry, however
  the range was listed) the walk stops and the visitor is Cloudflare's
  `CF-Connecting-IP`, which Cloudflare sets and a Worker cannot override. Every
  Cloudflare customer's Workers connect from those ranges and write their own XFF,
  so the chain left of a Cloudflare hop is never believed. Without
  `CF-Connecting-IP` the Cloudflare hop itself is used. A `CF-Connecting-IP` in
  Cloudflare's Workers range (2a06:98c0::/29, e.g. `2a06:98c0:3600::103`) is a
  Worker subrequest: that address is kept, but it is not a visitor Cloudflare
  located.
- `X-Plausible-IP` and `B-Forwarded-For` are ignored: Cloudflare and nginx pass a
  client-sent value through.

With the nginx block above, `TRUSTED_PROXIES=loopback` is enough for direct
visitors. Behind Cloudflare use `loopback,cloudflare`, or the Cloudflare edge
address is counted; nginx's `$remote_addr` then names a listed Cloudflare hop, so
Cloudflare's `CF-Connecting-IP` is used, while a request bypassing Cloudflare is
counted under its real address. Handoff and Redis-lease relays carry the original
peer in the secret-authenticated `x-evumi-handoff-peer`, so the decision uses the
client-facing peer, never the sibling replica. `/health/ready` reports
`trustedProxies` (keywords and `customRanges`, or `null`). Behind the Evumi origin
gateway (`scripts/berth-gateway.ts`) leave `TRUSTED_PROXIES` unset: the gateway
already replaces every forwarding and location header, and its loopback relay is
not a Cloudflare hop, so `cloudflare` location headers would be ignored.
The HTTP/1.1 upstream setting also avoids Bun response framing errors observed
with an HTTP/1.0 upstream. Never bypass TLS warnings to claim HTTPS works.

For a Cloudflare Worker gateway, use
[`deploy/cloudflare-gateway/worker.ts`](../../../deploy/cloudflare-gateway/worker.ts)
and its example Wrangler configuration. Keep `ORIGIN_SECRET` protected and
authenticate it at the origin before trusting `x-evumi-client-ip`. Event
forwarding must be registered with `ctx.waitUntil()` and use a bounded, complete
body so a departing browser does not cancel an already-uploaded event. Preserve
the origin response and receipt identity; never acknowledge before enqueue.
Enable only the sanitized intake logs, with automatic invocation logs and traces
disabled. Verify a real disconnect in the Worker runtime, origin readiness and a
validation-site receipt after deployment. See
[delivery retries](../../../docs/delivery-retries.md) for guarantees and limits.

Read `scripts/bootstrap.ts` for the current first-owner bootstrap arguments.
Do not rerun bootstrap against existing users or reset their credentials.
Email code login uses `RESEND_API_KEY` and `EMAIL_FROM`, e.g.
`Evumi <noreply@example.com>` on a verified Resend domain. Register that domain's
required DNS records, verify it with Resend, and then enable `ALLOW_SIGNUP=true`
if requested. Do not reuse the example domain or somebody else's sender.

Single sign-on is optional and instance-wide: set `OIDC_ISSUER`, `OIDC_CLIENT_ID` and
`OIDC_CLIENT_SECRET` (all three, or startup fails), register
`<APP_URL>/api/auth/callback/oidc` with the identity provider, and confirm
`/health/ready` reports `sso.ready: true`. Optional: `OIDC_NAME`, `OIDC_SCOPES`,
`OIDC_ALLOWED_DOMAINS`, `OIDC_ALLOW_SIGNUP` (defaults to `ALLOW_SIGNUP`) and `OIDC_ONLY`.
`OIDC_ONLY=true` refuses password and email-code sign-in for everyone; for an identity
provider outage use `bun scripts/admin.ts sso-break-glass user@example.com [minutes]`.
Do not set `OIDC_ASSUME_EMAIL_VERIFIED` unless the user accepts the account-takeover
risk. A team's two-factor requirement still means enrolling TOTP in Evumi. See
`docs-site/guides/sso.mdx`.

The in-app AI assistant ("Ask") is optional and bring-your-own-key: set `AI_PROVIDER`
(`anthropic` or `openai-compatible`) with `AI_API_KEY` (required for `anthropic`) and, for
`openai-compatible`, `AI_MODEL` and `AI_BASE_URL` (OpenAI, Azure OpenAI's `/openai/v1`, Ollama,
vLLM). Any `AI_*` value without a valid provider stops startup. Optional: `AI_MODEL` (default
`claude-opus-5-5` for `anthropic`), `AI_MAX_TOOL_CALLS`, `AI_USER_DAILY_REQUESTS` and
`AI_TIMEOUT_SECONDS`. `/health/ready` reports `ai: { configured, provider, model }`, never the
key. It sends questions and aggregated report results to that provider, so tell the user, and a
team owner or administrator must still turn it on per team (Team settings). See
`docs-site/guides/ask.mdx`.

The same mail configuration sends separate English signup, sign-in, password-reset
and team-invitation templates. Invitations include the team, role and a link to
`/invitations/:id`; opening that page must never grant membership. The recipient
must sign in with the invited email and explicitly accept within 48 hours. Check
that switching between login and registration returns to this confirmation page.
When mail is not configured, invitation links remain available to copy. When a
send fails, show an error and retain the pending invitation for retry; do not claim
successful delivery. Use a designated test recipient only when authorized.

For browser/app attribution and local icon coverage, see
[Browser detection](../../../docs/browser-detection.md). Collector classification
and persisted report results are separate verification gates.


Google imports/SEO use the team's Client ID and Client Secret from **Team settings
→ Integrations**; `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` are optional server
fallbacks. The server still requires a separate `TOKEN_ENCRYPTION_KEY`, and an OAuth redirect URI matching
`https://YOUR_DOMAIN/api/integrations/google/callback`. Enable the relevant GA4
Admin/Data and Search Console APIs and complete the application's existing Google
authorization flow. MCP uses Evumi's Better Auth OAuth flow; do not invent a
shared permanent MCP token as a shortcut.

Generate the encryption key with `openssl rand -base64 32` and write it directly
to the protected environment file. It must decode to **32 bytes**; a 64-character
hex string decodes to 48 bytes when treated as Base64 and disables credential
saving. Verify inside the **active app** without printing the key:

```sh
bun -e 'console.log({valid:Buffer.from(process.env.TOKEN_ENCRYPTION_KEY || "", "base64").length === 32})'
```

The private `compose.rollout.json` may override `deploy.env`; update both app
slots before a rolling cutover and verify the new runtime. Keep this key stable
and back it up with SQLite. Do not replace it when encrypted credentials already
exist without a migration that decrypts with the old key and re-encrypts with the
new one. Verify the team integration form allows saving; provider authorization
is a separate step requiring the team's actual Google credentials.

## Continuously refreshed public demo

When recurring synthetic data is requested, use the checkout's
`scripts/demo-refresh/` and `docs/demo-data.md`. The task explicitly selects the
existing public `demo.evumi.test` fixture by ID and demo marker, starts at today's
site-timezone midnight, and catches up completed minutes using durable receipts.
It must never target a business site or relabel generated traffic as real visits.
The host-network runner uses a short-lived container capped at 96 MiB/0.10 CPU,
follows the active app slot, and skips busy queues or deployments. Verify a real
scheduled invocation, final report persistence, and the visible demo badge.
Retain the checkpoint across upgrades; don't reseed the day on every tick.

## GeoIP and geographic reporting

GeoIP runs in the **app collector**, before queue insertion. Mounting an MMDB only
in analytics or setting `TRUST_PROXY` alone does not enable location. A country
database supplies country/territory only; use a city-capable MMDB, such as DB-IP
City Lite, when regions, cities and approximate map points are wanted. Verify the
chosen provider's license and attribution; use its official distribution and
record the edition/date and downloaded checksum. Never commit the database.

For the repository Compose file, configure both paths in the protected env file:

```dotenv
GEOIP_DATA_DIR=/opt/evumi/data/geoip
IP_GEOLOCATION_DB=/data/geoip/city.mmdb
```

`GEOIP_DATA_DIR` is a host directory containing `city.mmdb`;
`IP_GEOLOCATION_DB` is the app's container filename. For an existing custom Compose
file, explicitly verify the app environment and mount rather than assuming that
an env file is automatically forwarded. Leave `TRUST_PROXY=false` unless the
protected reverse-proxy chain overwrites X-Forwarded-For with the actual client
IP. Behind Cloudflare, verify its authenticated gateway and Nginx real-IP handling
end to end; a CDN location header alone is not Evumi's local GeoIP configuration.

### Edge location headers (`GEO_HEADERS`)

`GEO_HEADERS` lets the collector also use the location a trusted edge already
resolved, as a comma-separated priority list: `berth` (`X-Berth-Client-Country`,
country only; also makes `X-Berth-Client-IP` the visitor address), `cloudflare`
(`CF-IPCountry`, plus `CF-Region-Code`, `CF-Region`, `CF-IPCity` and coordinates
when the "Add visitor location headers" managed transform is on), `vercel`
(`X-Vercel-IP-*`) and `cloudfront` (`CloudFront-Viewer-*`). It is empty by default.
Unknown names fail startup.

Enable a source only when clients cannot reach the origin without passing that
edge; otherwise a visitor can choose their own country, including for site
country exclusions. Berth strips client-sent `X-Berth-*`. The Cloudflare gateway
Worker sends Cloudflare's location as `x-evumi-client-*` (region and city
percent-encoded), and the authenticated origin gateway turns it into the `cf-*`
headers and drops Berth's `X-Berth-Client-*`, which there describe the Worker's
Cloudflare egress rather than the visitor; unauthenticated requests lose every
forgeable location header there.

`TRUSTED_PROXIES` is not a substitute for locking the origin. With it set,
location headers are never read from an unlisted peer, and `cloudflare` headers
only when a Cloudflare address is the hop that saw the visitor (see the walk
above), so a client reaching a local nginx directly cannot forge `CF-IPCountry`.
That still trusts any Cloudflare zone: another customer's Worker connects from
Cloudflare's ranges, and its location headers are not Cloudflare's view of a
visitor. Enable `cloudflare` only when the origin accepts only your own zone
(Authenticated Origin Pulls or another origin lock) or the Evumi gateway. For
`vercel`, `cloudfront` and `berth` no address check is possible (no ranges are
bundled, and Berth's edge strips client `X-Berth-*` only on its own path): the
edge must be the only path to the origin, including to a local proxy in front of
it, or that proxy must strip the source's headers (and `X-Berth-Client-IP`) from
requests that did not arrive from the edge.

The MMDB and headers combine: when both name the same country, the MMDB result
(with its city ID) is kept, and a city and its region always come from one
source. An MMDB result without a city takes the edge's city, region and point
together (its own region is replaced); one with a city takes the edge's region
only when it has none and the edge names the same city. Without a city on either
side, the edge's region fills a missing one. A country-only header never discards
a known city. When they disagree, or no MMDB is configured, the edge location is
stored. `/health/ready` lists the
enabled sources in `geolocationHeaders`.

Use the image's current `geoLookup` implementation to test a known public IP
locally without logging visitors' addresses. Then check `/health/ready` for
`geolocation: "configured"` and confirm a real test-site visit in country/region/
city reports after the queue drains. `configured` checks configuration presence;
it is not an end-to-end lookup proof. Missing configuration leaves location empty
while intake continues. An unreadable or invalid configured MMDB fails startup.

Bun privately maps the MMDB rather than loading it all into the JavaScript heap;
resident mapped pages still count towards the container memory budget. The
current Bun runtime needs a writable descriptor: a read-only mount creates a
private temporary working copy, so reserve another database-sized amount of disk
per overlapping app slot. On a tight disk, a dedicated app-writable mount avoids
that copy; it must not grant access to unrelated host files. Download updates to a
new file, verify them, atomically replace the source, and recreate the app through
the supported rollout. Never truncate or overwrite a file while it is mapped.
Retention of the previous database and config makes a failed update reversible.

Interpret reports as network-derived, **session first-touch** geography, not GPS
or residence. Country codes stay stable for filters; localized labels are for
display. City points are approximate centers rounded to 0.1 degrees. Keep unknown
counts in the table/denominator without inventing map points; missing geography
alone does not identify bots. Overview current visitors uses 5 minutes; Realtime
uses 30 minutes. Preserve DB-IP attribution and Natural Earth map credits.

Raw IP is not retained in ordinary receipts/DuckDB/application logs. Installing
or updating an MMDB does not enrich old rows or existing session attribution.
Historical recovery requires separately retained, authorized evidence; preview
unique event/session matches, retain original values and apply an audited repair
without changing identities or counts. Do not guess from a hashed visitor ID.
Read `docs/geolocation.md` in the Evumi checkout for implementation details and
the integration skill's geographic MCP examples for read-only report diagnosis.

## Upgrade and rollback

Record the running image digest and sanitized deployment configuration. Back up
SQLite consistently, preserve Redis persistence, and quiesce analytics writes for
a consistent local DuckDB backup. A random copy of a live database file is not a
verified backup. Retain the matching previous image and configuration privately.

For app-only upgrades on an existing Linux host-network Compose/Nginx deployment,
use [the rolling runner](../../../docs/rolling-deploy.md). Prepare the reviewed
image first, start and health-check the alternate app, gracefully reload Nginx,
then drain the previous app. Keep the DuckDB owner and Redis running. Persist and
include `compose.rollout.json` for subsequent operations; it contains secrets.

For analytics changes, keep one writer and use the explicit analytics handover.
Reports may wait for at most 20 seconds; slower backups/migrations require a
planned query interruption, while intake can continue buffering. Breaking SQLite
or queue migrations cannot overlap app versions without a compatibility plan.
For other deployment topologies adapt the proxy/slot configuration deliberately;
the runner rejects bridge networking rather than applying host-only assumptions.
Never use `docker compose down -v`. Verify exact images, auth, assets, queue and
persistence after upgrade. Retain prior images/configuration and consistent
backups. Restoring old data blindly can discard newly accepted events.

References: [Compose file merging](https://docs.docker.com/compose/how-tos/multiple-compose-files/merge/),
[Resend domains](https://resend.com/docs/dashboard/domains/introduction).

### Bulk migration processes

Run large migration/upload helpers in a separate, short-lived container with an
explicit memory budget, leaving enough host memory for the running services.
A process started with `docker exec` shares the application's container memory
limit: an otherwise healthy collector can be killed when the helper allocates a
large manifest. Use Bun's `--smol` mode for bounded background tooling. Upload
through the normal import service with its checksums and resume checkpoints;
all DuckDB writes still belong to the existing analytics consumer. Do not launch
a second analytics writer against the live data directory.

### Shared daily email limits

Instance administrators configure `/settings/admin/email`. The default is enabled,
with three send attempts per recipient address per UTC calendar day. Sign-up,
sign-in, verification, password reset, invitations and resends share the allowance,
across teams and senders. Addresses are trimmed and compared case-insensitively;
distinct plus-addresses remain distinct. The setting and hashed-recipient usage
are stored in the control SQLite database, shared by rolling app slots and retained
across restarts. Changing or disabling the limit does not reset the day's usage.

A reservation is taken atomically before contacting Resend. Provider failures and
ambiguous timeouts retain the reservation, because the provider may already have
accepted the message; do not automatically retry or release it and risk sending
above the configured maximum. HTTP 429 reports daily exhaustion separately from
provider failures. UTC midnight (08:00 Beijing) starts a new allowance. Counters
older than 30 days are pruned on sending. Do not validate production limits by
sending unsolicited mail; use an injected sender and an isolated control database.


## Existing local data and S3 migration

Use [the online storage migration runbook](../../../docs/online-storage-migration.md) for an
existing installation. It covers local-only and incompletely synchronized sources, server-side
credential copies on Berth, SQLite/Litestream seeding, native DuckDB capture, final fingerprints,
receiver shutdown, committed-source recovery and the `storage-cutover.ts` operator command.
Check GeoIP and other local dependencies before target admission. A storage binding alone does
not move existing databases. Fresh multi-node installations use the separate bootstrap procedure
in that runbook.
