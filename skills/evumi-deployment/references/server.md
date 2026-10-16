# Server deployment and upgrades

Read the target version's Compose files first; preserve its actual environment
names and mounts. The examples below assume a fresh checkout and a protected
`.env` prepared for that server.

## Storage and Redis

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
}
```

For an outer CDN/proxy, configure trusted real-IP handling before relying on
`$remote_addr`. `TRUST_PROXY=true` is valid only when clients cannot bypass that
proxy and it overwrites forwarded headers. Do not trust arbitrary client XFF.
The HTTP/1.1 upstream setting also avoids Bun response framing errors observed
with an HTTP/1.0 upstream. Never bypass TLS warnings to claim HTTPS works.

Read `scripts/bootstrap.ts` for the current first-owner bootstrap arguments.
Do not rerun bootstrap against existing users or reset their credentials.
Email code login uses `RESEND_API_KEY` and `EMAIL_FROM`, e.g.
`Evumi <noreply@example.com>` on a verified Resend domain. Register that domain's
required DNS records, verify it with Resend, and then enable `ALLOW_SIGNUP=true`
if requested. Do not reuse the example domain or somebody else's sender.

Google imports/SEO require `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, the separate
token encryption key, and an OAuth redirect URI matching
`https://YOUR_DOMAIN/api/integrations/google/callback`. Enable the relevant GA4
Admin/Data and Search Console APIs and complete the application's existing Google
authorization flow. MCP uses Evumi's Better Auth OAuth flow; do not invent a
shared permanent MCP token as a shortcut.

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
