# RFC: Hot `.duckdb` + Cold Daily Sorted Zstd Parquet Tiering

- **Status**: Implemented (opt-in via `DUCKDB_COLD_ARCHIVE_DAYS`)
- **Scope**: `packages/analytics/src/cold-tier.ts`, `packages/analytics/src/index.ts`, `apps/analytics/src/runtime.ts`
- **Target Workload**: 50M–500M events/day (1.5B–15B events/month), single-writer `apps/analytics` with `handoff-v1` / `lease-v1`

---

## 1. Motivation & Problem Statement

In Evumi's default layout, every historical event and session stays in a single mutable per-team `.duckdb` database file (`t_<sha256>.duckdb`). At 10M–10B rows per team, four costs grow super-linearly:

1. **Checkpoint & WAL amplification**: DuckDB checkpoints rewrite modified RowGroups and maintain a growing block allocation map inside the mutable `.duckdb` file.
2. **Retention pruning (`pruneSiteRetention`)**: Deleting rows older than `retentionDays` issues full-table `DELETE` scans with `NOT EXISTS` anti-joins, leaving tombstoned RowGroups until compacted and spiking memory/I/O.
3. **Site deletion (`deleteSiteData`)**: `DELETE FROM events WHERE site_id = ?` scans multi-billion-row mutable storage under the single-writer serial gate, stalling live ingestion and reports.
4. **Backup / restore & storage footprint**: Mutable `.duckdb` files carry free-list slack and unsorted ingestion order (typically 25–97 B/event depending on batch size), whereas sorted immutable Zstd Parquet achieves **10–25 B/event** (4×–8× smaller than fragmented mutable tables).

## 2. Architecture Overview

Keep the **exact same single-writer architecture** (`apps/analytics` with one `DuckDBInstance` under `handoff-v1` or `lease-v1`), split per-team storage into two tiers:

```text
                       ┌────────────────────────────────────┐
                       │         apps/analytics             │
                       │  (single writer, single instance)  │
                       └──────────────┬─────────────────────┘
                                      │
          ┌───────────────────────────┴───────────────────────────┐
          ▼                                                       ▼
┌──────────────────────┐                             ┌───────────────────────────┐
│  HOT TIER (.duckdb)  │  Background Daily Archive   │  COLD TIER (Zstd Parquet) │
│  Last 1–7 UTC days   │ ──────────────────────────► │  Immutable completed days │
│  - events (writable) │   COPY ORDER BY             │  - sorted (site_id, ts)   │
│  - sessions (mutable)│   (site_id, received_at)    │  - Zstd level 3           │
│  - cold_partitions   │   + atomic TX DELETE        │  - RowGroup 122,880 rows  │
└──────────┬───────────┘                             └─────────────┬─────────────┘
           │                                                       │
           └───────────────────► ${db}.tiered VIEW ◄───────────────┘
                   (Hot UNION ALL Cold Parquet; skipped in O(1)
                    when query window starts strictly after max cold ts)
```

### 2.1 Zero-Breakage Transparent Query Layer (`${db}.tiered`)

- Base tables `${db}.main.events` and `${db}.main.sessions` **remain real DuckDB base tables** — preserving `DuckDBAppender`, `ALTER TABLE`, `events-schema.test.ts`, CE imports, and `native-migration` (`table_type = 'BASE TABLE'` in `main`).
- When a team has zero cold partitions (default when `DUCKDB_COLD_ARCHIVE_DAYS` is unset), `AnalyticsStore.readScope()` returns `db` directly — **zero view overhead and zero extra tables**.
- When cold partitions exist, `cold-tier.ts` maintains a `${db}.tiered` schema containing:
  - `${db}.tiered.events`: `SELECT <cols> FROM ${db}.main.events UNION ALL SELECT <cols> FROM read_parquet([...], union_by_name=true)`
  - `${db}.tiered.sessions`: `SELECT <cols> FROM ${db}.main.sessions UNION ALL SELECT <cols> FROM read_parquet([...], union_by_name=true)`
  - Passthrough views for auxiliary tables (`import_manifests`, `import_files`, `import_native_precedence`, `source_coverage`, `imported_*`, etc.).
- **O(1) Hot-Only Fast Path**: `AnalyticsStore.readScope(db, q.start)` checks cached `max(maxColdEventTs, maxColdSessionTs)`. Any "Today", "Last 24h", or "Realtime" query where `q.start - SESSION_WINDOW_MS > maxColdTs` reads `${db}` directly without touching Parquet footers.
- **Historical Payment Origin Continuity**: When cold sessions exist, `insertReceiptsWithCache` points payment webhook origin lookups (`sessionsOriginSource`) to `${db}.tiered.sessions` so 90-day subscription renewals still attribute to archived checkout visits.

### 2.2 File & Object Storage Layout

| Storage Backend | Path Template |
|---|---|
| Local volume (`DUCKDB_STORAGE=local`) | `<dataDir>/cold/<teamAlias>/<events\|sessions>/day=YYYY-MM-DD/part-<uuid>.parquet` |
| Object storage (`DUCKDB_STORAGE=s3`) | `s3://<bucket>/<prefix>/cold/<teamAlias>/<events\|sessions>/day=YYYY-MM-DD/part-<uuid>.parquet` |

Each Parquet file is exported with:
- `FORMAT PARQUET`
- `COMPRESSION ZSTD`, `COMPRESSION_LEVEL 3`
- `ROW_GROUP_SIZE 122880` (matching DuckDB's native vector/RowGroup boundary)
- `ORDER BY site_id, received_at, sequence, id` (for `events`) and `ORDER BY site_id, last_at, started_at, id` (for `sessions`)

Sorting by `(site_id, received_at)` maximizes Zstd dictionary/RLE compression and produces tight per-RowGroup `min/max` statistics on both `site_id` and `received_at`.

### 2.3 Catalog Metadata (`${db}.cold_partitions`)

Created lazily on first archive run (never mutating `schema_migrations` for non-tiered teams):

- `id`, `table_name` (`'events' | 'sessions'`), `day_utc`, `day_start`, `day_end`
- `min_ts`, `max_ts`, `min_site_id`, `max_site_id`, `sites_json`
- `excluded_sites_json`: tombstoned site IDs awaiting background physical compaction
- `row_count`, `file_bytes`, `path`, `created_at`

## 3. Crash-Safe 2-Phase Archival Protocol

Only completed UTC calendar days strictly before `cutoff = utcMidnight(now) - hotRetentionDays * 86_400_000` (`hotRetentionDays >= 1`) are eligible:

1. **Boundary session guard**:
   - Events whose session has `sessions.last_at >= cutoff` remain in hot `.duckdb` until that session closes.
   - Sessions with any hot event at `received_at >= cutoff` remain in hot `.duckdb`.
   - Non-native rows (`source_id != 'native'` or `import_id IS NOT NULL`) remain untouched.
2. **Phase 1 — Export & Verify**:
   - Write sorted Parquet to `.part-<uuid>.tmp.parquet` (local) or unique immutable S3 key.
   - Read back `count(*)`, `min/max` timestamps, and distinct `site_id`s from `read_parquet(tmpPath)` and verify row count matches the hot predicate count.
   - Atomically `rename()` local temp file to `part-<uuid>.parquet`.
3. **Phase 2 — Single Atomic DuckDB Transaction**:
   - `BEGIN TRANSACTION`
   - `INSERT INTO ${db}.cold_partitions ...`
   - `DELETE FROM ${db}.events WHERE <exact same predicate>`
   - `COMMIT`
4. **Post-Commit**:
   - Rebuild `${db}.tiered` views and run `CHECKPOINT ${db}` to reclaim hot `.duckdb` space.
   - **Crash before `COMMIT`**: Unregistered Parquet file is invisible to queries and never causes duplicates; hot data remains intact.
   - **Crash after `COMMIT`**: Partition row and hot deletion committed atomically; next attach detects `cold_partitions` and rebuilds `${db}.tiered` views automatically.

## 4. O(1) Retention Pruning & RowGroup-Pruned Site Deletion

### 4.1 Retention Pruning (`pruneSiteRetention`)

- **Whole-day single-site partition (`max_ts < cutoff` and `remainingSites == [siteId]`)**:
  - `DELETE FROM ${db}.cold_partitions WHERE id = ?` + `unlink(file)` — **O(1), zero row scan**.
- **Multi-site or cutoff-straddling boundary day**:
  - Only the affected partition is rewritten with `COPY (SELECT * FROM read_parquet(old) WHERE NOT (site_id = ? AND ts < ?) ORDER BY ...)`, atomically swapped in `cold_partitions`, and the old file unlinked.

### 4.2 Site Deletion (`deleteSiteData`)

1. **O(1) Partition & RowGroup Pruning**:
   - Skip partitions where `siteId < min_site_id || siteId > max_site_id || !sites.includes(siteId)`.
   - Verify Parquet RowGroup metadata via `parquet_metadata(path)` (`path_in_schema = 'site_id'`, `stats_min_value <= siteId <= stats_max_value`), skipping partitions whose RowGroups cannot contain `siteId`.
2. **Single-site partition**: Instant **O(1) drop** (`DELETE` metadata + `unlink`).
3. **Shared multi-site partition**:
   - **Immediate logical erasure (<50 ms)**: Append `siteId` to `excluded_sites_json` and rebuild `${db}.tiered` with `WHERE site_id NOT IN (...)` inside the same deletion workflow so deleted data vanishes immediately from all queries and exports.
   - **Asynchronous physical erasure**: Schedule `compactColdPartitions()` in the `"background"` lane to rewrite tombstoned Parquet files without `siteId`, swap paths atomically, clear `excluded_sites_json`, and unlink old files. Pending compactions automatically resume after restart.

## 5. Multi-Node, Handoff & Migration Interactions

- **Single-writer protocols (`handoff-v1` / `lease-v1`)**: All archival, compaction, and view updates execute inside `AnalyticsStore`'s single-writer serial gate; cold Parquet files are immutable and content-named by UUID, so lease failover never corrupts an in-flight export.
- **Native online migration (`EVUMI_MIGRATION_MODE`)**: Both `archiveColdDays` and `compactColdPartitions` call `this.nativeMigration?.fence(db)` so archival never mutates a team during an active baseline/streaming migration.
- **S3 / R2 object cleanup**: Local files are unlinked directly; for `DUCKDB_STORAGE=s3`, replaced/dropped S3 keys are immediately dereferenced from `cold_partitions` and can be garbage-collected by an S3 lifecycle rule or follow-up `objectStore.delete` sweep.

## 6. Operational Configuration & Rollout

- **Opt-in activation**: Set `DUCKDB_COLD_ARCHIVE_DAYS=3` (or `7`) on `apps/analytics`.
- **Internal lifecycle endpoints**:
  - `POST /lifecycle/archive-cold` (`{ teamId, hotRetentionDays?, maxDaysPerRun? }`)
  - `POST /lifecycle/compact-cold` (`{ teamId, maxPartitionsPerRun? }`)
  - `POST /lifecycle/cold-stats` (`{ teamId }`)
- **Rollout**: Enable first on high-volume teams with `hotRetentionDays=7`, verify `coldTierStats` and report parity across hot/cold boundary dates, then tighten to `hotRetentionDays=3` (or `1` for >200M events/day teams).
