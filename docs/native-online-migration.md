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

An owner-managed MVCC snapshot is read through the existing analytics process, never a second DuckDB process. Baseline chunks contain typed cell values, not SQL, DDL or filesystem paths. Chunks are normally 1,024 rows and shrink to a 16 MiB encoded limit; a single larger row requires an explicit transport change. The real historical fixture includes an approximately 3.9 MB CE manifest, which needs this larger limit after JSON escaping.

Native receipt and bot changes are journaled **in the same team transaction** as their data. Typed operations preserve event/session IDs, merges, historical attribution repairs, batch deduplication and the source bot-retention cutoff. Import staging/publication/revocation and operator clock/dimension repair writes are fenced while that team's migration is active; ordinary reporting and read-only import views remain available. New teams, source/control topology changes and application-level mutations still need reconciliation before cutover.

The source computes native fingerprints per chunk, and the receiver accumulates them transactionally with each chunk marker. The initial manifest reads counts and schema without hashing the full payload of every table under the source ingestion gate. After a complete baseline, per-table row counts and native fingerprints are checked before the receiver accepts deltas. Data and each accepted chunk/frame marker commit together. The relay applies up to 32 ordered frames within the same 4 MiB bound in one receiver transaction and acknowledges the final durable cursor once, avoiding one network round trip and fsync for every source batch. Source log rows are removed only after a matching acknowledged cursor/hash. Lost acknowledgements and receiver crashes are replay-safe; gaps, changed content at an existing cursor and foreign migration identities are rejected.

Rerun the **same configuration and migration ID** after a relay or receiver interruption. A source restart after the baseline is sealed resumes the durable journal. A source restart during an unfinished MVCC baseline invalidates that baseline: use a fresh migration ID and a new empty receiver directory. Never mix chunks from two snapshots.

## Capacity and completion

The coordinated app/analytics barrier and S3 cutover are described in
[online storage migration](online-storage-migration.md). The transport below remains available
for independently managed source and receiver installations.

Defaults: 10-minute snapshot lifetime, 32 MiB of unacknowledged journal per team, 4 MiB maximum delta frame, and at least 128 MiB source free disk. Snapshot lifetime/journal/disk limits invalidate migration without dropping accepted ingestion. The receiver must not cut over after invalidation. Limits are internal store options for tests; they are not arbitrary HTTP inputs.

Inspect authenticated `status` for `phase`, `cursor`, `ack`, `journalBytes` and failure reason. The relay reports observed cursor lag, not a guarantee that the source is permanently idle. For a consistent final comparison, first establish an application/queue write barrier and stop unsupported scheduled mutations; then reconcile all accepted queue work and refresh mutable control/static data. `fingerprints` supplies a cursor and all native table fingerprints for that barrier. Do not compare two moving snapshots and call mismatched totals corruption.

This transport does not perform the application write barrier, copy control state, switch routing or activate the receiver. The `scripts/storage-cutover.ts` workflow adds the app and analytics barrier, complete-team checks, control-replica preparation and target admission. Deployment configuration, credentials, receiver shutdown and public routing remain explicit operator steps in that runbook. Keep the source owning writes until they are complete. After the final source write barrier, exact reconciliation and operator approval, finalize the receiver with `end` and its exact durable `cursor` before disabling migration mode and activating it. This marks the transfer complete without starting consumers or changing traffic. It also permits that data directory to become a source for a later move; an unfinished receiver cannot change owner modes. After target writes begin, pointing back at a stale source is not a safe rollback.

## Verification

Run `bun run check` and `bun run test`. The native migration tests cover session merges across midnight, earlier attribution changes, exact decimal/integer identities, bots, source transaction rollback, duplicate chunks/frames, changed replays, cursor gaps, receiver reopen, source restart and bounded failure states. The authenticated transport tests cover both credentials, body limits and error redaction.

Explicit process-level rehearsal:

```sh
EVUMI_MIGRATION_REHEARSAL=1 bun tests/integration/native-migration-http.ts
```

It runs separate source/receiver analytics processes bound to loopback, an independent offered load, lost acknowledgements, SIGKILL recovery and final exact table/report comparison. Optional `EVUMI_REHEARSAL_ANALYTICS` must point to an **offline consistent copy**, never the production directory; `EVUMI_REHEARSAL_TEAMS` supplies its team IDs. Artifacts contain private data and stay in a mode-0700 temporary directory. An explicit private `EVUMI_REHEARSAL_PEERS` JSON file can instead supply isolated `source` and `receiver` peers to test different Linux runtimes and independent container limits through SSH tunnels. In that mode process kills are not injected; the local-process rehearsal supplies the crash checks. It continues offered load for at least three minutes after baseline completion. This fixture has no production control accounts, queues, schedulers or traffic routes.
