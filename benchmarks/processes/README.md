# Analytics process comparison

This experimental fixture compares **one, two and four analytics owner processes**.
It runs the real `apps/analytics/src/index.ts`, `IngestQueue` and DuckDB reporting
code from one immutable Evumi image. No production service or database is used.

The target is the user's InstaBox VM. At preparation time (2026-10-18), that
account is still waitlisted: **no InstaBox deployment or capacity measurement has
been completed**. A local smoke test establishes wiring and correctness only.

Local verification passed on 2026-10-18: all six combinations of 1/2/4 processes
and balanced/hot traffic reconciled 1,600 seed events plus 100 new events across
16 sites, survived graceful analytics restart, and had no OOM or unexpected
restart. Effective CPU/memory limits were inspected. The amd64 image ran under
emulation on an arm64 OrbStack host, so no capacity conclusion is drawn. See
[the compact verification evidence](results/2026-10-18-local-smoke.json).

## What is being compared

Each trial has eight synthetic teams and two sites per team. One stable fixture
route, `teamNumber % processCount`, selects both the Redis logical database and
the analytics report endpoint. Every owner has a separate Docker data volume;
no two processes open the same DuckDB file. The same team never spans processes.
This is a benchmark prototype, not production application routing or dynamic
tenant migration. Imports, bot traffic, R2, GeoIP, public collector validation,
TLS, authentication and front-end rendering are outside this comparison.

The load starts at normalized receipts entering the **real durable queue** and
ends at DuckDB reports. Intake latency means queue acknowledgement, not database
commit or browser `/api/event` latency. Per-site reconciliation after draining
checks committed events, pageviews, visitors and visits. A duplicate receipt
replay and cross-team query check run before timed stages. After the trial the
analytics processes restart and the same counts are checked again.

| Resource | 1 process | 2 processes | 4 processes |
| --- | ---: | ---: | ---: |
| Analytics CPU quota, total | 3 | 3 | 3 |
| Analytics memory, total | 4 GiB | 4 GiB | 4 GiB |
| DuckDB buffer limits, total | 2 GiB | 2 GiB | 2 GiB |
| DuckDB threads, total | 4 | 4 | 4 |
| Attached team capacity, total | 8 | 8 | 8 |
| Ingest worker slots, total | 4 | 4 | 4 |

Analytics shares CPUs 1–3. Redis (0.25 CPU, 512 MiB) and the generator (0.75 CPU,
1.5 GiB) share CPU 0. Swap is disabled for all fixture containers. At least four
Docker CPUs and 7 GiB RAM are required; the intended VM has 4 vCPUs / 8 GiB.
The 6 GiB container budget leaves nominal headroom for the host. Quotas are a
controlled comparison, not a claim that all deployments should use these values.

One Redis instance is shared in both variants, with AOF `appendfsync always` and
`noeviction`; its logical database number isolates worker discovery. Docker's
internal network exposes no host ports, and runtime containers have no Docker
socket or production credentials. Generated fixture secrets stay in ignored
`.benchmark/processes/` files. Results contain synthetic IDs only.

## Workload and fairness

- Each fresh trial seeds 400,000 events, deterministically distributed across
  sites: four pageviews and one custom event per visitor, 100 paths and two
  property values. Every trial uses fresh volumes and identical seed data.
- All sites are queried before timing to initialize and warm their databases.
- Rates of 100, 300 and 600 receipts/second run for 60 seconds each, alongside
  eight continuous report clients. Queries rotate overview, page, source,
  browser and country reports. This deliberately exceeds a normal dashboard's
  refresh frequency.
- `balanced` spreads traffic across teams. `hot` sends 80% of events and report
  requests to one team; other-team report latency is recorded separately.
- Three repeats rotate process order: 1/2/4, 4/2/1, 2/4/1. Report each repeat and
  their variation, not just the fastest run. Stages accumulate the same workload
  within a trial; compare matching rate stages only. If an earlier stage drops
  events, later stages have different histories and are not comparable capacity
  results; rerun those stages with fresh fixtures and a sustainable prior load.
- The open-loop intake scheduler records omitted requests when it falls behind
  or reaches 128 outstanding requests. Scheduled latency includes generator
  delay. Do not claim a target rate was sustained if requests were omitted or
  rejected, queries failed, or the generator reached its CPU/memory limit.

Capture P50/P95/P99, successful throughput, query error counts, queue age and
drain time, per-container CPU/memory/IO, OOMs and restarts. Resource and queue-age
peaks are sampled and must not be described as continuous maxima. Use each
stage's `startedAt`, `intakeFinishedAt` and `drainedAt` (Unix milliseconds) to
separate timed workload, drain, seed and restart resource samples. A successful
exit is not a latency SLO: review the measured latency and queue growth as well
as the `passed` correctness/error flags.

## Run on the test host

Use a checkout of the intended revision and build it, or transfer its reviewed
image to the test host. Capacity runs reject a non-native image architecture;
emulation is permitted only for the explicitly labelled smoke test. This harness
requires Docker Compose v2 and Python 3; Bun is provided by the Evumi image.

```sh
docker build -t evumi:process-benchmark .
python3 scripts/benchmark-processes.py --image evumi:process-benchmark --smoke
python3 scripts/benchmark-processes.py --image evumi:process-benchmark
```

For a longer experiment:

```sh
python3 scripts/benchmark-processes.py --image evumi:process-benchmark \
  --seconds 120 --seed 1600000 --rates 100,300,600 --repeats 3
```

The runner verifies image/checkout hashes of analytics, queue, shared and import
sources, then records the Docker host, image ID, checkout revision, effective
container limits and workload arguments. Each trial is a unique
`evumi-process-bench-*` Compose project. Only that trial's disposable containers
and volumes are removed in cleanup. Logs, resource samples, reconciliation,
restart audit and generated Compose configuration remain under
`.benchmark/processes/<run>/`. An interrupted host process may need its exact
generated Compose project cleaned up; never use a global Docker prune or Redis
flush.

Evaluate whether extra processes reduce cross-team interference enough to
justify their additional baseline memory, routing, ownership and operations
cost. Sharding by team cannot parallelize one large team's serial database
operations. A single process with four DuckDB threads may still make individual
queries faster; measure both single-team and cross-team behavior before deciding.
