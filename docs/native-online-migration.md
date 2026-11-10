# Native online analytics migration

Introduced in v0.2.11. This is an opt-in **analytics data transport**, not an automatic production cutover. Normal deployments keep it disabled. The app does not expose these endpoints publicly.

## Prepare the owners

Update both installations to the same release through the normal release pipeline before enabling migration. Keep one analytics writer per data directory. On an installation that already uses ownership handoff, retain that protocol; introducing handoff to a legacy non-handoff owner is a separate deployment step.

Source analytics:

- Set `EVUMI_MIGRATION_MODE=source`.
- Set a random `EVUMI_MIGRATION_SECRET` of at least 32 characters, different from `INTERNAL_API_SECRET`.
- Keep the existing data directory, queue consumers, ingestion and public routing. A migration begins only when the authenticated `start` command is issued.

Receiver analytics:

- Set `EVUMI_MIGRATION_MODE=receiver` and a separate migration secret.
- Use a new empty, private data directory. Existing business data is never overwritten by the receiver.
- Receiver mode does not start ingestion, bot or import consumers. Direct ingestion and administrative mutations are also rejected in the store.
- Do not run public accounts, notifications or scheduled imports against restored production control data during preparation.

The relay calls `/migration` with both the existing internal Bearer credential and `X-Evumi-Migration-Token`. Use verified HTTPS or loopback SSH tunnels; do not publish an unauthenticated or plaintext analytics endpoint. Neither credentials nor data bodies are logged. Responses have `Cache-Control: no-store`.

## Run the relay

Create a mode-0600 JSON file outside the repository with these fields (replace placeholders privately):

```json
{
  "source": {"url":"http://127.0.0.1:18788/migration","internalSecret":"SOURCE_INTERNAL_SECRET","migrationSecret":"SOURCE_MIGRATION_SECRET"},
  "receiver": {"url":"http://127.0.0.1:28788/migration","internalSecret":"RECEIVER_INTERNAL_SECRET","migrationSecret":"RECEIVER_MIGRATION_SECRET"},
  "migrationId":"a-new-uuid-for-this-baseline",
  "teamIds":["every-source-team-with-analytics-data"],
  "cutoffUtc":"2026-10-30T00:00:00Z",
  "followSeconds":3600
}
```

```sh
EVUMI_MIGRATION_CONFIG=/private/operator/migration.json bun scripts/native-migrate.ts
```

The cutoff is fixed for the run. It prioritizes pre-cutoff event rows, then other native tables and the hot partition; it is **not** the replication cursor. The manifest covers every recognized native table, including sessions, receipt deduplication, imports, coverage rules, bots and retained repair audit tables. Unknown source tables or incompatible receiver schemas fail explicitly.

An owner-managed MVCC snapshot is read through the existing analytics process, never a second DuckDB process. Baseline chunks contain typed cell values, not SQL, DDL or filesystem paths. Chunks are 1,024 rows unless `chunkRows` says otherwise and shrink to a 16 MiB encoded limit; a single larger row requires an explicit transport change. The real historical fixture includes an approximately 3.9 MB CE manifest, which needs this larger limit after JSON escaping.

Native receipt and bot changes are journaled **in the same team transaction** as their data. Typed operations preserve event/session IDs, merges, historical attribution repairs, batch deduplication and the source bot-retention cutoff. Import staging/publication/revocation and operator clock/dimension repair writes are fenced while that team's migration is active; ordinary reporting and read-only import views remain available. New teams, source/control topology changes and application-level mutations still need reconciliation before cutover.

The source computes native fingerprints per chunk, and the receiver accumulates them transactionally with each chunk marker. The initial manifest reads counts and schema without hashing the full payload of every table under the source ingestion gate. After a complete baseline, per-table row counts and native fingerprints are checked before the receiver accepts deltas. Data and each accepted chunk/frame marker commit together. The relay applies up to 32 ordered frames within the same 4 MiB bound in one receiver transaction and acknowledges the final durable cursor once, avoiding one network round trip and fsync for every source batch. Source log rows are removed only after a matching acknowledged cursor/hash. Lost acknowledgements and receiver crashes are replay-safe; gaps, changed content at an existing cursor and foreign migration identities are rejected.

Rerun the **same configuration and migration ID** after a relay or receiver interruption. A source restart after the baseline is sealed resumes the durable journal. A source restart during an unfinished MVCC baseline invalidates that baseline: use a fresh migration ID and a new empty receiver directory. Never mix chunks from two snapshots.

## Capacity and completion

The coordinated app/analytics barrier and S3 cutover are described in
[online storage migration](online-storage-migration.md). The transport below remains available
for independently managed source and receiver installations.

Defaults: a baseline snapshot that expires after 10 minutes without progress, 32 MiB of unacknowledged journal per team, 4 MiB maximum delta frame, and at least 128 MiB source free disk. Snapshot/journal/disk limits invalidate migration without dropping accepted ingestion. The receiver must not cut over after invalidation. Journal and disk limits are internal store options for tests. No limit is an HTTP input.

## Stages, limits and timing

| Stage | Source keeps serving | Time is dominated by | Bound |
| --- | --- | --- | --- |
| `start`: pin the snapshot, count tables | Yes | One count per table under the owner's serial gate | None; logged as `manifestMs` |
| Baseline copy: `chunk` then `receive-chunk`, one after another | Yes | Rows × (read and encode on the source, two transfers of the chunk, one insert transaction on the receiver) | Snapshot idle window and lifetime, journal size, free disk |
| `receive-seal`: count and fingerprint every table on the receiver | Yes | One full scan of the receiver's tables | Snapshot idle window |
| Streaming: `read`, `apply-many`, `ack` | Yes | Source write rate, up to 32 frames per round | Journal size, free disk |
| Final barrier (`storage-cutover.ts verify`/`cutover`) | **No, requests wait** | Draining the last frames, one full-table fingerprint on each side per team, receiver shutdown, target start | The entrance's request timeout and waiting-request limit |

### Snapshot lifetime

The baseline reads from one pinned snapshot. Up to v0.2.30 it expired a fixed 10 minutes after `start`, so a copy that was still advancing was thrown away and had to start again with a new ID and an empty receiver. Now:

- **Idle window, 10 minutes.** The snapshot expires when the relay has not reached a new chunk position for this long. Asking for a later position renews it, because the relay only moves on after the receiver durably accepted everything before it. Repeating the same position does not renew it.
- **Absolute lifetime, 24 hours.** A safety net. Progress never extends it.
- The journal and free-disk limits still apply during the baseline. On a busy source they, not the clock, end a baseline that takes too long: frames are only acknowledged after the baseline is sealed, so everything written during the copy must fit in the 32 MiB journal.

Set on the **source** analytics service, in milliseconds. Unset keeps the default. A malformed or out-of-range value stops startup.

| Variable | Default | Range |
| --- | --- | --- |
| `EVUMI_MIGRATION_SNAPSHOT_IDLE_MS` | `600000` | 100 – 86,400,000 |
| `EVUMI_MIGRATION_SNAPSHOT_MAX_MS` | `86400000` | 100 – 604,800,000 |

An expired baseline reports its cause in `status.reason`: `no baseline progress within the idle window` or `absolute snapshot lifetime reached`. Both need a new migration ID and an empty receiver.

Each chunk is read by seeking past the last row of the previous chunk. Earlier releases skipped rows with `OFFSET`, which rescanned the table for every chunk, so the copy time grew with the square of the table size. A relay that resumes in the middle pays one `OFFSET` read and then seeks again.

### Relay settings

Optional fields in the relay configuration. For `storage-cutover.ts`, put them in a `relay` object.

| Field | Default | Range | Use |
| --- | --- | --- | --- |
| `chunkRows` | `1024` | 1 – 8192 | Rows asked for per chunk. Larger chunks mean fewer round trips and larger request bodies. |
| `requestTimeoutMs` | `30000` | 1,000 – 600,000 | Deadline for one request including its body. Raise it, or lower `chunkRows`, when a chunk cannot cross the link in time. |
| `catchUpIntervalMs` | `1000` | 0 – 60,000 | While one team's baseline is copied, teams that are already prepared are drained at most this often. `0` drains after every chunk, as earlier releases did. |

A failing request is tried nine times, so one stuck chunk can take about `9 × requestTimeoutMs` before the relay gives up. When you raise `requestTimeoutMs` above about 60 seconds, raise `EVUMI_MIGRATION_SNAPSHOT_IDLE_MS` on the source to stay above that, or the snapshot expires while the relay is still retrying.

The defaults for `chunkRows` and `requestTimeoutMs` are the values earlier releases hard-coded. No measurement from a real link exists yet to justify other numbers.

The receiver cuts off a request body only when no further part of it arrives for 15 seconds. Earlier releases allowed 15 seconds for the whole body, which a 16 MiB chunk on a slow link could not meet however often it was retried.

A response that is cut off mid-body is retried like any other transport failure. Every command is replay-safe.

### Reading the timing logs

Nothing below contains row values, credentials or endpoints.

**Relay** (`native-migrate.ts` prints JSON lines to stdout; `storage-cutover.ts` prints the same stage lines to stderr and keeps its single result line on stdout):

| `stage` | Fields | Meaning |
| --- | --- | --- |
| `source_manifest` | `tables`, `rows`, `seconds` | Snapshot pinned and counted. |
| `receiver_ready` | `phase`, `seconds` | Receiver accepted the manifest. `phase: "baseline"` with offsets above zero is a resume. |
| `baseline` | `table`, `partition`, `offset`, `total` | One chunk accepted. `native-migrate.ts` only. |
| `baseline_copied` | `chunks`, `rows`, `bytes`, `seconds`, `sourceSeconds`, `receiverSeconds`, `retries`, `resumed` | The copy of one team. `sourceSeconds` is reading plus download; `receiverSeconds` is upload plus import. `bytes / seconds` is the throughput the link and both stores sustained. |
| `receiver_verified` | `seconds` | Receiver counts and fingerprints matched. |
| `team_prepared` | `seconds`, `totalSeconds` | Source sealed; the team is streaming. |
| `baseline_verified` / `prepared` | `seconds`, `source`, `receiver` | End of preparation. `source` and `receiver` hold, per command, `calls`, `retries`, `ms` (including retries and backoff), `bytesOut` and `bytesIn`. |
| `app_paused`, `analytics_paused` | `seconds` | Start of the write barrier. |
| `team_verified` | `drainRounds`, `drainSeconds`, `fingerprintSeconds` | Final tail and exact comparison for one team, inside the barrier. |
| `barrier_verified` | `teams`, `secondsSincePause` | Everything verified; requests have waited this long so far. |
| `receiver_finalized`, `receiver_stopped`, `sources_committed` | `seconds` | Remaining steps inside the barrier. |

The write barrier lasts from `app_paused` until the target reports ready. The relay sees it up to `sources_committed`. The target's own start time is in the target's log.

**Source analytics** (one line each, prefixed `Evumi migration`):

```text
Evumi migration baseline started team=T tables=25 rows=115788 manifestMs=20 idleWindowMs=600000 maxLifetimeMs=86400000
Evumi migration baseline sealed team=T elapsedMs=5700 idleMs=12 chunks=114 rows=115788 bytes=58112345 readMs=1900 plan=24 offset=0 journalBytes=20480 cursor=7
Evumi migration baseline expired team=T elapsedMs=612000 idleMs=600004 chunks=40 rows=40960 bytes=... readMs=... plan=3 offset=39936
Evumi migration invalidated team=T phase=baseline journalBytes=33554000 frameBytes=41200 cursor=812 ack=0
```

`readMs` is the time the source spent reading and encoding chunks. `elapsedMs - readMs` is everything else: both transfers, the receiver and the relay. `idleMs` is the time since the last new position. On `expired`, `plan` and `offset` show where the copy stopped.

While the snapshot is open, the source's authenticated `status` also returns `baseline` with `elapsedMs`, `sinceProgressMs`, `idleRemainingMs`, `lifetimeRemainingMs`, the last position and the same counters.

**Same-volume handoff** (app and analytics, prefixed `Evumi handoff`):

```text
Evumi handoff released ownership generation=12 drainMs=140 closeMs=310
Evumi handoff took ownership generation=13 openMs=820
Evumi handoff kept ownership generation=12 drainMs=10003 reason=drain-deadline
```

Requests wait from the start of the drain on the old instance until `took ownership` on the new one: `drainMs + closeMs + openMs`, plus up to one ownership poll.

### Versions

The commands, their fields and the persisted migration state are unchanged, so a relay, source and receiver from v0.2.30 work with newer ones in any combination, and an owner that restarts on the other release continues a sealed migration. Two differences follow the side that runs the new release: only a new **source** renews its snapshot on progress and seeks, and only a new **receiver** applies the stall-based body deadline. The same-volume handoff exchanges the same requests and ownership records as before; only log lines were added.

Inspect authenticated `status` for `phase`, `cursor`, `ack`, `journalBytes` and failure reason. The relay reports observed cursor lag, not a guarantee that the source is permanently idle. For a consistent final comparison, first establish an application/queue write barrier and stop unsupported scheduled mutations; then reconcile all accepted queue work and refresh mutable control/static data. `fingerprints` supplies a cursor and all native table fingerprints for that barrier. Do not compare two moving snapshots and call mismatched totals corruption.

This transport does not perform the application write barrier, copy control state, switch routing or activate the receiver. The `scripts/storage-cutover.ts` workflow adds the app and analytics barrier, complete-team checks, control-replica preparation and target admission. Deployment configuration, credentials, receiver shutdown and public routing remain explicit operator steps in that runbook. Keep the source owning writes until they are complete. After the final source write barrier, exact reconciliation and operator approval, finalize the receiver with `end` and its exact durable `cursor` before disabling migration mode and activating it. This marks the transfer complete without starting consumers or changing traffic. It also permits that data directory to become a source for a later move; an unfinished receiver cannot change owner modes. After target writes begin, pointing back at a stale source is not a safe rollback.

## Verification

Run `bun run check` and `bun run test`. The native migration tests cover session merges across midnight, earlier attribution changes, exact decimal/integer identities, bots, source transaction rollback, duplicate chunks/frames, changed replays, cursor gaps, receiver reopen, source restart and bounded failure states. The authenticated transport tests cover both credentials, body limits and error redaction.

Explicit process-level rehearsal:

```sh
EVUMI_MIGRATION_REHEARSAL=1 bun tests/integration/native-migration-http.ts
```

It runs separate source/receiver analytics processes bound to loopback, an independent offered load, lost acknowledgements, SIGKILL recovery and final exact table/report comparison. Optional `EVUMI_REHEARSAL_ANALYTICS` must point to an **offline consistent copy**, never the production directory; `EVUMI_REHEARSAL_TEAMS` supplies its team IDs. Artifacts contain private data and stay in a mode-0700 temporary directory. An explicit private `EVUMI_REHEARSAL_PEERS` JSON file can instead supply isolated `source` and `receiver` peers to test different Linux runtimes and independent container limits through SSH tunnels. In that mode process kills are not injected; the local-process rehearsal supplies the crash checks. It continues offered load for at least three minutes after baseline completion. This fixture has no production control accounts, queues, schedulers or traffic routes.
