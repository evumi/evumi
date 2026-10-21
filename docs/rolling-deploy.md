# Rolling application deployment

For an existing **Linux, host-network Docker Compose + host Nginx** installation,
`scripts/deploy-rolling.py` starts a second app, checks its exact release version,
intake and reports, reloads Nginx, and drains the old app for at least 65 seconds.
Redis and the sole DuckDB owner continue running during an app-only upgrade.
The runner copies previous hashed assets into the candidate so open tabs can
still load their existing bundles. It never prints expanded environment secrets.

Prerequisites: a reviewed, already-pulled/built image with its version label;
`compose.yml` and protected `deploy.env`; Python 3, Docker Compose and host Nginx;
a single `proxy_pass http://127.0.0.1:8787;` in the specified Evumi Nginx file.
The app must mount `/data/control`, expose `/health/live`, `/health/ready` and
`/health/reports`, and accept `PORT`. Both ports must be available on loopback.
The new release's SQLite migrations and queue formats must support overlap with
the previous app. This is not an automatic solution for breaking schema changes.

```sh
# Run on the server. Use the reviewed image digest or locally verified image tag.
python3 scripts/deploy-rolling.py --directory /opt/evumi \
  --nginx /etc/nginx/conf.d/evumi.conf --image ghcr.io/evumi/evumi:VERSION
```

The first upgrade switches from `app:8787` to `app_next:8797`; the next switches
back. Use `--ports` for a different fixed pair. The default drain is 70 seconds.
Both slots share the existing SQLite/import/GeoIP mounts; neither mounts DuckDB.
The script requires at least 160 MiB available host memory and 80 MiB free disk
before starting, but those checks do not guarantee enough capacity under load.
Monitor the shared host and leave enough headroom for ingestion and backups.

The persistent `compose.rollout.json` holds the image, port and active slot's
configuration. It includes resolved environment values: keep it mode 0600 and
out of Git/logs. For all subsequent operations include it:

```sh
docker compose --env-file deploy.env -f compose.yml -f compose.rollout.json ps
```

Do not run an unrelated `compose up` or `down` during rollout. Redis is never
recreated. A failed candidate leaves the previous app serving. A failure after
switching restores the previous app and Nginx configuration. Each rollout saves
its private config, consistent SQLite backup and journal in `rollout-TIMESTAMP`.
After interruption or for an explicit rollback:

```sh
python3 scripts/deploy-rolling.py --directory /opt/evumi \
  --nginx /etc/nginx/conf.d/evumi.conf --rollback /opt/evumi/rollout-TIMESTAMP
```

Rollback changes images/routing, **not databases**. Review backwards compatibility
before downgrade. Retain prior images, configuration and backups until verified.

## Analytics upgrades

Only add `--upgrade-analytics` when analytics code/storage changes require it.
After switching the healthy app, the runner stops the old analytics owner,
archives the quiescent local data directory, then starts the replacement. There
are never two writers to the same database. Intake still buffers in Redis.
Read-only reports retry connection failures for at most their existing 20-second
deadline (up to 64 waiting queries); writes are never automatically replayed.
A slow backup, migration or startup can exceed that deadline and return 503.
Therefore the single-writer analytics upgrade is not an unlimited zero-downtime
query guarantee. Back up and rehearse long migrations separately. For R2, follow
the storage-specific snapshot/restore runbook; a local directory archive alone
is not a full object-store backup.

Validate public HTTPS, auth/session continuity, real JS assets, queue acceptance
and eventual persistence separately. Use only a dedicated validation site for
synthetic events and record continuous probe results across the switch.

## Deploying without a registry login

For an existing server without GHCR credentials, run the private repository's
`Export published image` workflow with the released version. It downloads the
release manifest, pulls the published Linux amd64 image by digest, verifies its
version and source revision, and exports a one-day Actions artifact. No registry
token is included. Download the artifact with repository access, verify
`image.tar.gz.sha256`, and stream the archive to `docker load` on the server.
Confirm the loaded image ID matches `image.json` before using the rolling deploy
runner. This deploys the published image without rebuilding it or granting a
long-lived package token.
