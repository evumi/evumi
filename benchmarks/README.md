# Low-memory benchmark

For the separate experimental single-process versus multi-process comparison,
see [Analytics process comparison](processes/README.md). Its resource budget
and workload differ from this low-memory benchmark; do not compare their
numbers directly.

These measurements cover the local-volume backend and an unreleased storage/queue update. They do not describe the published v0.1.0 image or R2 throughput.

## Resources and workload

The app, analytics process and Redis share CPU 0 and a total quota of **1 CPU**, with swap disabled. CPU quotas are 0.20 for the App, 0.70 for analytics and 0.10 for Redis. Memory limits are 256 MiB + 512 MiB + 128 MiB = **896 MiB**. This leaves a nominal 128 MiB of a 1 GiB budget; the host OS, Docker, reverse proxy and load generator are outside the containers and must be budgeted on a real server. The test host is an Apple M4 Max running Linux arm64 in OrbStack, not a 1 GiB VPS.

- DuckDB 1.5.6: one instance, one thread, 128MB buffer limit, at most four attached team databases. Bun analytics runs with `--smol`.
- Three teams, six sites, independent durable team queues, two active ingestion workers.
- Every run uses fresh synthetic network identities; up to 100,000 identities per site. The workload rotates 100 paths, 80% pageviews and 20% custom events, with one property containing two possible values. No GeoIP database or TLS is enabled.
- Redis 7.4.6: AOF `appendfsync always`, `noeviction`, 64 MiB dataset limit, 128 MiB container limit. AOF does not make the in-memory queue unlimited.
- A separate host load generator sends actual `/api/event` HTTP requests. HTTP 202 must not carry the dropped-event header. Each site's accepted count is reconciled with DuckDB after draining.
- The mixed workload continuously runs one report request at a time, rotating page/source/browser/country breakdowns and an overview every fifth request. It is intentionally denser than a dashboard refreshed every few seconds.

## Acceptance

Sustained stages require zero rejected/omitted events, exact per-site persistence counts, ingestion P95 below 250 ms, no failed/paused queues, sampled oldest queue age below five seconds, drain below five seconds, no OOM/restarts, and report P95 below one second with zero report errors. Queue age is sampled approximately every second and memory approximately every five seconds; these are sampled measurements, not continuous maxima.

The outage burst has a different purpose: stop analytics, accept 10,000 events into Redis, restart the App while analytics remains stopped, then restart analytics and reconcile every accepted event. Its queue age and latency are reported separately; it is not a sustained-throughput test. The generator uses at most 256 concurrent HTTP requests, **not 10,000 simultaneous connections or 10,000 events/second**.

## Verified results — 2026-10-15

All rows below use the same image identifier reported by Docker: `sha256:249cb624280afb2ec87cf0ad88d86dde3801de5a7ade7fadcd3810343bd1c026`. The image contains the changes accompanying this evidence; it was built while the worktree was dirty on base commit `58cf20e`. The [compact evidence](results/2026-10-15-local-1cpu.json) records immutable image identity, actual container limits, per-site reconciliation, distinct visitor increments and measured latencies without credentials or event payloads.

| Scenario | Stored events before | Accepted / committed | Intake P95 | Reports | Drain | Outcome |
| --- | ---: | ---: | ---: | --- | ---: | --- |
| 100 events/s, 300 s | 275,715 | 30,000 / 30,000 | 142.94 ms | None | 1.418 s | Sustained criteria passed |
| 25 events/s + one continuous report, 180 s | 305,715 | 4,500 / 4,500 | 114.74 ms | 1,393; P95 203.70 ms | 0.609 s | Sustained criteria passed |
| Analytics offline; 10,000 events, up to 256 HTTP requests | 318,653 | 10,000 / 10,000 | 5,417.62 ms | Unavailable as expected | 4.489 s after recovery | Outage/restart reconciliation passed |

The first two stages added 30,000 and 4,500 distinct simulated visitors; this is not one visitor repeatedly refreshing a page. Sampled oldest queue ages stayed below 1.93 s. Sampled total container memory peaked at 436.07 MiB and 587.34 MiB respectively; these Docker statistics are not whole-host RSS. No OOM, unplanned restart, queue failure, rejected event or report error occurred in these runs.

The outage test took **146.821 s to send** 10,000 events at 68.11/s with 256 concurrent HTTP requests. The collector remained ready, reports returned unavailable, and the collector was restarted before analytics recovery. Every site reconciled after draining. This row passes the outage-specific checks, **not** the sustained latency/queue-age checks (`stable` is false by design for an offline database). Memory sampling during this stage covers intake while analytics is stopped; it must not be read as the peak during recovery.

These are verified operating points, not a measured absolute maximum. The tests retain an accumulated fixture between runs; starting counts are explicit rather than assuming an empty database. Redis capacity, a prolonged database outage and extreme concurrent HTTP load still bound acceptance. No result establishes that a 1 GiB server can accept one million simultaneous events.

## DuckDB storage micro-benchmark — 2026-11-12

`packages/analytics/benchmarks/storage.ts` measures DuckDB alone, in process, with the analytics limits (1 thread, 256MB) on synthetic rows in a temporary directory. It does not use the App, Redis, HTTP or container quotas above, so its numbers must not be compared with the sustained runs. The [evidence](results/2026-11-12-duckdb-storage.json) was recorded on darwin arm64 (Apple Silicon), Bun 1.4.3.

- **Writes:** 300 transactions of 128 rows after reopening at 256MB, each with the receipt probe the store uses (a keyed `id IN` lookup with the key; a ±10 minute `received_at` window plus `id IN` without). Keyed tables larger than the limit are built at 4GB first. At 1M events the key costs 203 MB vs 59 MB of file and 107 MB vs 9.4 MB of memory. The window probe is slower per batch (p50 2.32 vs 1.52 ms) because it scans events inside the window, about 120,000 at this density. At 3M events the keyed table fails its first batch with out-of-memory; without the key it uses 177 MB of file, 10 MB of memory and 2.18 ms p50.
- **Rebuild:** the production `dropEventsPrimaryKey` rebuilds a keyed 3M-event table at 256MB in 2.1 s. The file stays at 509 MB; free blocks are reused, not returned.
- **Buckets:** one year of New York time, three runs each, median. Bucketing alone takes 484 ms with per-row `timezone()` vs 127 ms with inlined offsets. A 365-day series with unique visitors takes 377 vs 201 ms, and 30 days 61 vs 47 ms. The script checks that both return identical rows.

```sh
bun run packages/analytics/benchmarks/storage.ts --out benchmarks/results/<date>-duckdb-storage.json
```

## Reproduce

Build the current checkout first; `BENCH_IMAGE` is persisted in the fixture environment so later Compose recreations use the same image. The harness checks that App and analytics image IDs match.

```sh
docker build -t evumi:benchmark .
BENCH_IMAGE=evumi:benchmark bun run benchmark:setup
bun run benchmark -- --rates=100 --seconds=300 --teams=3 --sites=2 --visitors=100000
bun run benchmark -- --rates=25 --queries=1 --seconds=180 --teams=3 --sites=2 --visitors=100000
bun run benchmark -- --burst=10000 --outage=true --seconds=300 --teams=3 --sites=2 --visitors=100000
# Removes only the dedicated benchmark containers/volumes, keeping result files:
bun run benchmark:stop
```

The fixed project `evumi-benchmark-1c1g` uses ports 18090/18091 and its own volumes. It must never be merged with the demo or production Compose project. Credentials and raw trials stay in ignored `.benchmark/`; do not commit its fixture environment. A new fixture starts empty; the published runs preserve the existing test dataset between stages, with row counts recorded in the evidence.

For an installation using an existing image, apply `compose.1c1g.yml` after `compose.yml`. Validate actual host memory before using this profile in production. Tenants, event properties, retention, report concurrency, storage latency and imports all change capacity. Sustained 10,000 events/second, millions of historical rows, long soak tests, physical 1 GiB hosts and real S3/R2 failure recovery have not been validated.
