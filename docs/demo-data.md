# Continuously refreshed demonstration data

The public `demo.evumi.test` fixture can receive small, synthetic journeys
through the normal durable ingestion queue. It uses the existing **Demo data**
badge, goals and funnels. Only a site that matches all three conditions is allowed:
its explicitly supplied ID, the exact `demo.evumi.test` domain, and an existing
`demo_datasets` marker plus public visibility. Business sites are rejected.

The generator produces a few hundred visitors per day, with quieter nights and
weekends. It includes pages, source campaigns, countries/regions/cities,
browser/OS/device combinations, signup, project creation, purchases, report
downloads and engagement. Events carry `demo=true` and a versioned `dataset`
property; these are illustrations, not measured customer activity or capacity
benchmarks. Countries and approximate city coordinates are synthetic fixtures.
No visitor IP address or original User-Agent is generated or retained.

Each run fills completed minutes from its durable SQLite cursor to now. The
initial run starts at midnight **today in the site's timezone**, leaving previous
history intact. A restart catches up missed minutes. Stable receipt IDs and a
persisted outbox make retries safe even if a process exits after queue acceptance
but before advancing its cursor. Existing analytics receipt deduplication prevents
duplicate counting. Do not delete/reset the cursor or change the dataset version
as a routine upgrade; doing so can introduce overlapping demo populations.

## Run from the application checkout

With the app's `SQLITE_PATH`, `REDIS_URL`, and queue partition configuration:

```sh
DEMO_SITE_ID=YOUR_EXISTING_DEMO_SITE_ID bun --smol scripts/demo-refresh/index.ts
```

The app does not open DuckDB: it submits batches through `IngestQueue.enqueue`.
A tick stops after about 40 seconds and leaves a cursor for the next run. A busy,
paused or failed ingestion queue defers demo generation. A JSON result with
`queued` means accepted into Redis; confirm stats after the analytics worker has
processed them before claiming persistence.

## Host-network Docker Compose schedule

For the host Nginx deployment using app ports 8787/8797 and
`compose.rollout.json`, build the small operational bundle on the build machine:

```sh
bun build scripts/demo-refresh/index.ts --target=bun --packages=external --outfile=demo-refresh.js
```

Upload it as `/opt/evumi/ops/demo-refresh/refresh.js` and upload
`scripts/demo-refresh/run.py` beside it. Keep the directory private to the operator.
Run the wrapper once before enabling its schedule:

```sh
python3 /opt/evumi/ops/demo-refresh/run.py --directory /opt/evumi \
  --site-id YOUR_EXISTING_DEMO_SITE_ID
```

The wrapper follows the active application image and control-volume mount. It
starts a short-lived container with a separate 96 MiB memory limit and 0.10 CPU,
passes only the SQLite/Redis/partition settings, and removes the temporary private
environment file on exit. It requires at least 120 MiB spare host memory and
80 MiB free disk, never overlaps another tick or a rolling deployment, and bounds
the child process lifetime. The existing app, analytics and Redis keep running.
Do not use this wrapper unchanged for a bridge-network or multi-host installation.

For a root-managed Linux host, install `/etc/cron.d/evumi-demo-refresh`:

```cron
* * * * * root /usr/bin/python3 /opt/evumi/ops/demo-refresh/run.py --directory /opt/evumi --site-id YOUR_EXISTING_DEMO_SITE_ID >> /var/log/evumi-demo-refresh.log 2>&1
```

Rotate the log daily with a short retention (for example seven compressed files).
To pause, remove only this cron entry; retain the cursor, events and private
configuration. Monitor disk growth through the normal retention/storage policy.
This job adds data and never purges analytics history.

Verify a scheduled tick runs without an interactive shell, the cursor advances,
the queue drains and today's public report contains pageviews and conversions.
Rerunning the same completed minute must enqueue zero additional receipts. Check
both the synthetic-data badge and realtime report in the deployed UI.
