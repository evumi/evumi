# Multi-node deployment

By default Evumi keeps its state on a node-local volume: the control SQLite file, the
handoff ownership file, the DuckDB files and the import spool. One app process and one analytics
process write it, and a platform must keep them on that node.

Multi-node mode removes the volume. Any number of app and analytics replicas run on any nodes; one
of each holds a Redis lease and writes, the others forward to it and take over when it stops
renewing. Visitors' events are answered by whichever replica they reach, so with geo routing each
region collects locally. It is still three services: app, analytics and Redis.

Without `EVUMI_OWNERSHIP=redis` nothing changes.

## Configuration

| Variable | Service | Meaning |
|---|---|---|
| `EVUMI_OWNERSHIP` | app, analytics | `redis` enables multi-node mode. Analytics also requires `DUCKDB_STORAGE=s3`. |
| `DUCKDB_STORAGE=s3`, `DUCKDB_S3_*` | analytics | Team databases in object storage, as in [DuckDB storage](duckdb-storage.md#可选对象存储). Use the `-object-storage` image. |
| `EVUMI_S3_BUCKET`, `EVUMI_S3_PREFIX` | app, analytics | Object storage for the control database replica and import spools. Prefix defaults to `evumi`; give each installation its own. |
| `EVUMI_S3_ENDPOINT`, `EVUMI_S3_REGION`, `EVUMI_S3_USE_SSL` | app, analytics | Hostname[:port] without scheme (path-style is used when set), region (default `auto`), `false` for plain HTTP to a private endpoint. |
| `EVUMI_S3_ACCESS_KEY_ID`, `EVUMI_S3_SECRET_ACCESS_KEY` | app, analytics | Credentials scoped to that bucket. Passed to Litestream through its environment only. |
| `EVUMI_LEASE_BOOTSTRAP` | app | `1` only for a brand-new installation with no data anywhere. See below. |
| `BERTH_INSTANCE_HOST` (or `EVUMI_HANDOFF_HOST`) | app, analytics | Private IPv4 address or single-label private name other replicas use to reach this one. Berth sets `BERTH_INSTANCE_HOST` to its per-instance alias, `<slug>--i<id>`; it wins over `EVUMI_HANDOFF_HOST`. Optional when the container has exactly one IPv4 address and every replica shares its network. |
| `DUCKDB_WRITER` | analytics | Set by the host platform to the DuckDB writer protocol it deployed under. `handoff-v1` requires `EVUMI_HANDOFF=1`, `lease-v1` requires `EVUMI_OWNERSHIP=redis`; analytics refuses to start otherwise. The images declare the protocols they implement in the `dev.berth.duckdb.writer` label. |
| `EVUMI_HANDOFF_COMPATIBILITY` | app | As for handoff: replicas of incompatible versions never forward to each other. |
| `LITESTREAM_BIN` | app | Path of the Litestream binary. The image ships v0.5.18 at `/usr/local/bin/litestream`. |
| `REDIS_URL`, `INTERNAL_API_SECRET`, `BETTER_AUTH_SECRET` | all | Identical on every replica. |

The app's listener (`PORT`) must be reachable from the other replicas over the private network.
Forwarded requests carry `INTERNAL_API_SECRET` and are accepted only from peers that present it.

## Writer lease

`packages/shared/src/lease.ts`. The lease is a Redis key set with `NX PX` (TTL 15 s) holding the
holder's address and a generation taken from a counter that is never reset, so each holder has a
larger generation than every holder before it.

- The holder renews every 3 s. If a renewal fails, or 7.5 s (half the TTL) pass without one, it
  stops serving, closes its runtime and exits; the platform restarts it as a non-holder. It stops
  well before the key can expire, so two writers never overlap.
- A non-holder tries to acquire on every tick. Requests it receives (other than intake, below) are
  forwarded to the known holder, at most 3 hops and never retried; while there is no holder they
  wait up to 20 s and then get `503` with `Retry-After: 1`.
- A graceful stop (SIGTERM) drains requests, closes the runtime, lets Litestream finish its last
  sync, and only then releases the lease, so a planned switch loses nothing. It keeps renewing
  until that release, so a slow drain never lets the next holder open beside it.
- A new holder opens at once only when the previous generation released on a planned stop.
  Otherwise (a crash, or a Redis failover that lost the lease record while its holder still runs)
  it waits half the TTL plus one renewal interval and a second (11.5 s by default), by which time
  any earlier holder has fenced itself. The holder re-checks its lease before it publishes
  `CURRENT` and before it starts queue workers.
- `/_evumi/ready` is ready on the holder once its runtime is open, and on other replicas once a
  holder is known or local intake is ready.

## Control database (Litestream)

`apps/server/src/storage/control-replica.ts`. SQLite stays a local file; Litestream streams it to
`<prefix>/control/gen-<generation>/` once a second. `<prefix>/control/CURRENT` names the newest
generation that is known to restore.

A new holder:

1. refuses to start if `CURRENT` is not older than its own generation;
2. if `CURRENT` exists, deletes any local file and restores that generation (`-integrity-check
   quick`); a missing replica is an error, never an empty database;
3. with no `CURRENT` and a local file (an upgraded volume installation), uses that file as the seed.
   Never delete `CURRENT` by hand: a node with an old local file would then become the seed;
4. with neither, refuses to start unless `EVUMI_LEASE_BOOTSTRAP=1`, so wrong credentials or a wrong
   bucket can never start an empty installation;
5. refuses a generation whose path already has objects (Redis lost its counter and another
   process replicates as that generation), skipping ahead instead;
6. starts `litestream replicate` into its own generation path, test-restores it until it succeeds,
   then moves `CURRENT` forward and deletes generations older than the previous one.

`CURRENT` only moves forward: it is written with `If-Match` on the version just read (or
`If-None-Match: *` when absent), so a slower older generation can never point it back. The object
store must support conditional PUTs (R2, S3 and VaultS3 do). Because each holder writes only to its
own path, a fenced holder that is still uploading cannot change what the next holder restores.

An unplanned crash of the holder can lose up to about one second of control-database writes
(for example a settings change made in that second). Events are not stored in SQLite and are not
affected.

## Event intake on every replica

A replica that does not hold the lease answers these requests itself instead of forwarding them:

- `POST` and `OPTIONS /api/event`;
- `GET`/`HEAD /js/:name` and `/sdk/:name`;
- `/health/live` and `/health/ready`.

It enqueues events into the same Redis queue as the holder. The holder answers the same paths from
its own database, as a single instance always did.

### Control data from the holder

Site configuration, salts and event sequence values come from the holder's internal endpoints under
`/_evumi/intake/`:

- `GET site?domain=`: site and collection preferences;
- `GET salts?at=`: salts for that UTC day and the previous one;
- `POST sequence?count=`: reserves `count` (at most 10,000) consecutive event sequence values.

All three require the `X-Evumi-Intake-Auth` token, an HMAC derived from `INTERNAL_API_SECRET`,
compared in constant time; anything else gets the same `404` as an unknown path. The origin gateway accepts runtime forwarding authenticated with `INTERNAL_API_SECRET` on
its service port. Other callers can reach only `/_evumi/ready` under that prefix. Gateway
deployments advertise their reachable service port through `EVUMI_HANDOFF_PORT`.

| Data | Fresh | While no holder is reachable |
|---|---|---|
| Known site + preferences | 30 s | served for up to 5 min after the last refresh |
| Unknown domain | 10 s | not served stale: 503 |
| Salts | until the end of their UTC day + 10 min | same; a new day needs the holder |
| Sequence block | until its 1,000 values are used | the rest of the block; then 503 |

At most 10,000 domains are cached. Salts and sequence values are never generated by a replica;
without them it answers `503` (`Retry-After: 1`), which the tracker retries with the same
`evumi_event_id`, so a retried event is counted once. Site setting changes reach replicas within
about 30 seconds.

`Receipt.sequence` breaks ties after `received_at` within a session; it is not an identity
(deduplication uses the receipt ID). Blocks are reserved from the SQLite `ingress` counter in one
statement, so values are unique across replicas but only increasing per replica. Unused values
leave harmless gaps. After an unplanned holder crash the counter can be up to a second behind; a
reused value only affects tie-breaking between events in the same millisecond.

## Analytics

`apps/analytics/src/index.ts`. Analytics uses the same lease under its own key (`analytics`). Only
the holder opens DuckDB and runs the batch, bot and import consumers; other replicas forward
queries to it and stay warm. Team databases must be in object storage (`DUCKDB_STORAGE=s3`):
analytics refuses to start in this mode with local DuckDB files, because they cannot follow the
writer to another node, and it refuses `EVUMI_MIGRATION_MODE`, which needs a single fixed instance.

A batch is acknowledged to the queue only after its DuckDB transaction commits through the object
storage extension, and the order ledger advances only after that. The extension tests in
`packages/analytics/src/object-storage.test.ts` check, on the local object backend, that

- a batch whose ingest returned survives `SIGKILL` immediately afterwards, with no close or
  checkpoint;
- a node that has only the object root, without the previous owner's directory, reads the same data;
- if two writers ever share one object root, one of them fails loudly and every batch either of
  them acknowledged is present exactly once. The lease is what prevents this; the test checks that a
  fencing failure loses nothing.

These run with `EVUMI_OBJFS_EXTENSIONS` pointing at an installed signed extension. They have not
yet been repeated against a real S3 service.

### Moving existing local DuckDB data

For the complete SQLite and DuckDB workflow, configuration, commands and recovery steps, see
[the online storage migration runbook](online-storage-migration.md).

A deployment whose DuckDB files are on a volume moves them with
[native online migration](native-online-migration.md), using an object-storage receiver:

1. Keep the current analytics as the source (`EVUMI_MIGRATION_MODE=source`); ingestion continues.
2. Start one receiver with `EVUMI_MIGRATION_MODE=receiver`, `DUCKDB_STORAGE=s3`, a new empty data
   directory and a new `DUCKDB_S3_PREFIX`. Do not set `EVUMI_OWNERSHIP` on it.
3. Run the relay per team until the receiver has the baseline and the journal is drained, then
   finalize with `end` and the exact cursor. Fingerprints must match before `end`.
4. Switch analytics to `EVUMI_OWNERSHIP=redis` with the same `DUCKDB_S3_*`. Keep the old volume
   until the new deployment has been checked; it is the rollback.

`native-migration.test.ts` covers this path (local source, object receiver, writes during the move,
reopening the receiver as a normal store).

## Queue recovery

In multi-node mode only (single-node mode keeps BullMQ's defaults): BullMQ fails a batch after it
stalls more than `maxStalledCount` times; Evumi sets this to 3, so a writer lost mid-batch during a
failover does not stop the team's queue. When a new writer starts it retries batches that failed only by stalling (DuckDB ignores a batch it already committed) and
resumes the queue if nothing else failed. Poison batches and blocked intake still wait for an
operator, as described in [ingest recovery](ingest-recovery.md).

## Imports

With `EVUMI_S3_BUCKET` set, the app uploads an import's spool directory to `<prefix>/imports/<id>/`
before enqueueing it, writing `.complete.json` last. The analytics writer downloads it to a local
temporary directory, verifies it with the usual checksums, stages it, and deletes both copies on
success. A failed import keeps its upload for retry; removing the import deletes it.

An upload that is in progress when the app's holder changes is lost; the import then fails its
checksum and asks the user to upload again. It never imports partial data.

## Limits

- One app writer and one analytics writer at a time; the other replicas forward to them. Adding
  analytics replicas adds standby capacity, not write throughput.
- Takeover after an unplanned crash takes the lease TTL (15 s), the fence wait (11.5 s) and the
  time to restore and verify the control database, which grows with its size.
- Sequence blocks a replica reserved from an earlier holder are dropped when the holder changes,
  so values repeated after a crash only overlap for the last second of the old holder.
- Redis must be highly available: the lease, the queue and the order ledger live there. Run an
  odd number of Redis members, at least three, with `min-replicas-to-write 1` (Berth does both:
  its Evumi template installs three members and accepts only 1, 3 or 5). A partition that leaves
  the holder with the old primary while a replica is promoted elsewhere then cannot give two
  writers: the old primary has no replica, refuses the renewal, and the holder fences itself
  within half the TTL. With fewer members that holder keeps renewing until the partition heals.
- The same setting means Redis refuses writes, and so intake and the queue stop, while the
  primary has no replica connected (two of three members lost).


## Online conversion from local volumes

The source runs the new release under its existing `handoff-v1` ownership protocol. Configure
`EVUMI_CUTOVER_ID` with a new installation-specific identifier, `EVUMI_MIGRATION_SECRET` with
a separate random secret, and `EVUMI_S3_*` with a new private destination prefix. Source analytics
also runs with `EVUMI_MIGRATION_MODE=source`. The app continues using its current local SQLite
file during preparation. When the selected bucket equals `BERTH_S3_BUCKET`, app and analytics
can use the matching `BERTH_S3_ACCESS_KEY_ID` and `BERTH_S3_SECRET_ACCESS_KEY` binding credentials.
Explicit application credentials take precedence. A binding for another bucket is never used.

Start one object-storage receiver and use `scripts/native-migrate.ts` to copy every team's
baseline and follow its journal. Preserve the source's complete team set and account for teams
created during copying. Check pending import spools and move them to the configured S3 import
prefix before allowing their workers to run on another node.

Start the target app and analytics under `EVUMI_OWNERSHIP=redis`, with the same cutover ID and
object-store prefix. Analytics uses the completed receiver's `DUCKDB_S3_*` target. These processes
listen while awaiting a durable admission object. They cannot acquire a lease or open their
writer before the source grants admission. Keep their public routes inactive during preparation.
The authenticated `/_evumi/owner` response supplies each target's identity, reachable URL and
compatibility identifier. The gateway advertises its service port, including when its internal
application listener uses another port.

The active source owner's `POST /_evumi/cutover` accepts JSON with `id`, `action` and, for commit,
`target` from that authenticated identity response. Every request requires both
`X-Evumi-Handoff-Auth` with `INTERNAL_API_SECRET` and `X-Evumi-Migration-Token` with
`EVUMI_MIGRATION_SECRET`. Responses use `Cache-Control: no-store`. The operations are as follows.

- `status` reports the durable phase, preparation state and target.
- `prepare` seeds and verifies the app's live SQLite replica in S3. Repeating it in the same
  runtime reuses that replica. Analytics checks that its source migration configuration is active.
- `pause` persists a source fence, waits for accepted HTTP responses to finish, and stops its
  background writers. SQLite finishes its last Litestream sync. Analytics retains the authenticated
  `/migration` transport for the final delta and fingerprint comparison. Ordinary requests wait.
- `resume` reopens the local source before commit. A process restarted during a pause stays fenced
  for operator recovery. It never automatically restores the old writer.
- `commit` authenticates the nominated target, closes the source, persists its permanent retirement,
  then publishes the target's S3 admission object with a conditional PUT. A lost publication response
  can be retried with the same target. The source confirms the actual holder is ready, including through a nominated standby, before forwarding
  queued requests. Restarted retired sources continue forwarding without opening their old databases.

Prepare both sources while they still serve. For the final barrier, pause the app first so control
state and team topology stop changing, then pause analytics. Drain the journal for every team,
compare exact native fingerprints and cursors, finalize the receiver with `end`, and stop the
receiver cleanly to release its object-store writer. Only then commit analytics and the app to
their staged targets. Confirm control data, retained sessions, queued events and reports before
moving public routes and retiring source instances. Source retirement is permanent after commit.
Recovery after that point moves forward with the migrated state.

The first target consumes a separate one-use S3 admission proof with a conditional PUT. This
proof lets that first holder skip the crash-fencing delay because the source has already closed.
Later holders use the ordinary lease fencing rules, including after Redis loses a lease record.

Waiting requests retain their original bodies and are forwarded once. Existing request deadlines
and queue capacity still apply. Rehearse the barrier with realistic data and measured S3 latency
before production so that the final sync, restore and target opening fit those bounds.

The disposable `scripts/e2e-online-cutover/run.ts` fixture exercises local SQLite and DuckDB
sources, real VaultS3, a native migration receiver, gated lease targets, the origin gateway and
continuous event requests. It checks table fingerprints before commit, the latest control write,
accepted-event totals and retired-source restart behavior. Images default to
`evumi:online-cutover-test` and `evumi:online-cutover-object-test`; the
`EVUMI_CUTOVER_TEST_IMAGE` and `EVUMI_CUTOVER_OBJECT_IMAGE` variables select other locally built
images. Its private artifacts contain only isolated fixture data.
