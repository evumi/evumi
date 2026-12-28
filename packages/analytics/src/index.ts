import { NativeMigration, type MigrationOptions } from './native-migration';
import type { NativeMutation } from './native-mutations';
import { repairDimensions } from "./dimension-repair";
import { RuntimeCleanupError } from '@evumi/shared/runtime-cleanup';
import { repairClock } from "./clock-repair";
import { createBotTable, insertBots, botReport, crawlReport } from "./bots";
import type { BotCategory, BotReceipt, QueueBatch } from "@evumi/shared";
import { dropEventsPrimaryKey, dropSessionsIndexes, eventsHavePrimaryKey, hasExpiredIngestBatches, INGEST_BATCH_RETENTION_MS, insertReceiptsWithCache, pruneIngestBatches, sessionsHaveIndexes, type CommittedSiteFact } from './ingest-batch';
import { createTeamIngestCache, type TeamIngestCache } from './ingest-cache';
import {
	archiveColdDays as archiveColdDaysImpl,
	buildPrunedTableSources,
	compactColdPartitions as compactColdPartitionsImpl,
	deleteSiteFromColdPartitions,
	getColdTierStats,
	hasColdOverlap,
	hasColdPartitionsTable,
	pruneColdPartitionsForRetention,
	rebuildTieredViews,
	type ColdArchiveResult,
	type ColdTierMeta,
	type ColdTierStats,
} from './cold-tier';
export type { ColdArchiveResult, ColdTierStats } from './cold-tier';
import { initializeStorage, type StorageOptions } from './storage';
export { storageFromEnv, installObjectStorage } from './storage';
export { migrationLimitsFromEnv } from './native-migration';
import { StatsQueryEngine } from './stats-query';
import { validStatsQuery, statsRange, statsV1Plan, formatStatsV1, type StatsV1Endpoint, type StatsQuery } from '@evumi/shared';
import { HistoryReports, type CoalescedBreakdownSpec, type SharedTotals, type SiteReadFacts } from './history-reports';
import { CeStorage, createCeTables, validCeTarget, type CeTargetSpec } from './ce-storage';
import { readCePackageHeader, inspectCeRows, fileBytes, canonical } from '@evumi/imports/ce';
import { funnelResult, exploreResult, type JourneyEvent } from "./funnels";
import {
	currentRollupWatermark,
	dropSessionRollup,
	ensureSessionRollup,
	loadExistingSessionRollup,
	MIN_SESSIONS_FOR_ROLLUP,
	syncSessionRollupInTx,
	type SessionRollupState,
} from "./rollup";
import { queryRetention } from "./retention";
import { queryWebVitals, queryWebVitalsBreakdown } from "./web-vitals";
import { queryErrorIssue, queryErrors } from "./errors";
import { validErrorFingerprint, validErrorsOptions, validWebVitalsBreakdown } from "@evumi/shared";
import {
	deleteSiteAnalytics,
	pruneSiteRetention,
	exportPlausibleCsvTables,
	exportRawEvents,
	exportFullBreakdownCsv,
	type FullBreakdownExportOptions,
} from "./site-lifecycle";
import {
	validFunnel,
	validExplore,
	type RetentionEventSpec,
	type RetentionInterval,
} from "@evumi/shared";
import {
	DuckDBInstance,
	type DuckDBConnection,
	type DuckDBValue,
} from "@duckdb/node-api";
import { mkdirSync } from "node:fs";
import { availableParallelism } from "node:os";
import { resolve } from "node:path";
import { createHash } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { SESSION_WINDOW_MS, field, reportScope, bounceEligibility, excludeDiagnosticSQL, excludeNonTrafficSQL, NON_TRAFFIC_EVENT_NAMES, localTimestampSQL, type ReportTableSources } from "./report-sql";
import { createImportTables, ImportStorage } from "./import-storage";
import { readBundle, readUmamiBundle, validSpec, type ImportSpec, type SourceFile, type UmamiRange } from "@evumi/imports";
import {
	type GoalDefinition,
  validGoalDefinitions,
  validBreakdownOrder,
	type GoalReport,
	type DimensionReport,
	type FunnelResult,
	type FunnelStep,
	type ReportDimension,
	HttpError,
	type IngestBatch,
	type Overview,
	type OverviewCard,
	type OverviewMetrics,
	type Receipt,
	type ReportRequest,
	type SiteSummary,
	hourBuckets,
	validTimezone,
} from "@evumi/shared";

const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;
const teamAlias = (id: string) =>
	`t_${createHash("sha256").update(id).digest("hex")}`;
type Row = Record<string, any>;
type Lane = "light" | "priority" | "read" | "write" | "background";
export type RequestTiming = { waitMs: number; execMs: number };
type BreakdownOrder = import("@evumi/shared").BreakdownOrder;
type QueuedBreakdownMeta = {
	scopeKey: string;
	dimension: ReportDimension;
	limit: number;
	search: string;
	offset: number;
	order: BreakdownOrder;
};
type TouchedSiteRange = { minTs: number; maxTs: number };
type CachedTotalsEntry = { promise: ReturnType<SharedTotals>; team: string; siteId: string; start: number; end: number };
type CachedBreakdownEntry = { report: DimensionReport; team: string; siteId: string; start: number; end: number };
type Job = {
	kind: Lane;
	team?: string;
	concurrent?: boolean;
	breakdownMeta?: QueuedBreakdownMeta;
	/** Populated by `ingestMany` when a normal commit touches only specific `(siteId, [minTs, maxTs])` ranges. */
	touchedRanges?: Map<string, TouchedSiteRange>;
	queuedAt: number;
	signal?: AbortSignal;
	timing?: RequestTiming;
	abort?: () => void;
	interrupted?: boolean;
	run: (conn: DuckDBConnection) => Promise<unknown>;
	resolve: (value: unknown) => void;
	reject: (error: unknown) => void;
};
const NON_TRAFFIC_SET = new Set<string>(NON_TRAFFIC_EVENT_NAMES);
const EMPTY_PROPS: Record<string, string> = Object.freeze({});
const MAX_SITE_FACTS_PER_TEAM = 256;
const INGEST_BATCH_PRUNE_INTERVAL_MS = 86_400_000;
const COLD_ARCHIVE_CHECK_INTERVAL_MS = 6 * 3_600_000;
const ROLLUP_SYNC_MAX_SESSIONS = 250_000;
const ROLLUP_BACKOFF_MS = 5 * 60_000;
const MAX_SINGLE_BATCH_EVENTS = 4_096;
const MAX_COALESCED_BATCH_EVENTS = 65_536;
const UNSIGNED_INT_RE = /^\d+$/;
function compareSequence(a: string, b: string): number {
	if (a === b) return 0;
	if (UNSIGNED_INT_RE.test(a) && UNSIGNED_INT_RE.test(b)) {
		if (a.length !== b.length) return a.length - b.length;
		return a < b ? -1 : 1;
	}
	return BigInt(a) < BigInt(b) ? -1 : 1;
}
/** One instance, one connection, bounded attached catalogs. All access passes the serial gate. */
export class AnalyticsStore {
	private lanes: Record<Lane, Job[]> = { light: [], priority: [], read: [], write: [], background: [] };
	private running?: Job;
	private activeReaders = new Set<Job>();
	private readPool: Array<{ conn: DuckDBConnection; busy: boolean }> = [];
	private primaryBusy = false;
	private maxReadConcurrency = 1;
	private defaultRunAndReadAll: DuckDBConnection["runAndReadAll"];
	private idle: (() => void)[] = [];
	private request = new AsyncLocalStorage<{ signal?: AbortSignal; timing?: RequestTiming }>();
	private aging = { read: 250, write: 1000, background: 10000 };
	private writesByTeam = new Map<string, number>();
	private globalWrites = 0;
	private totalsCache = new Map<string, CachedTotalsEntry>();
	private coalescedBreakdowns = new Map<string, CachedBreakdownEntry>();
	private siteFacts = new Map<string, Map<string, SiteReadFacts>>();
	/** Cached published import_files rows per `(db, siteId)` so native-only sites skip metadata queries. */
	private publishedImports = new Map<string, Map<string, Row[]>>();
	private totalHits = 0;
	private cancelled = 0;
	private interrupted = 0;
	private pending = 0;
	private attached = new Map<string, string>();
  private initialized = new Set<string>();
	private closed = false;
	private importRunning = false;
  private nativeMigration?: NativeMigration;
  /** Bounded per-team hot ingestion caches (dedup filter, active sessions, coverage, appender plans). */
  private teamCaches = new Map<string, TeamIngestCache>();
  /** Cold Parquet tier metadata per attached catalog alias. */
  private coldMeta = new Map<string, ColdTierMeta>();
  /** Per-team session rollup materialization state (derived `${db}.rollup` schema). */
  private rollupStates = new Map<string, SessionRollupState>();
  /** Teams with a background session rollup build currently queued/running. */
  private rollupBuilds = new Set<string>();
  /** Backoff deadlines after failed/timed-out rollup builds to avoid repeated retries. */
  private rollupBackoffUntil = new Map<string, number>();
  /** Last wall-clock timestamp when each team checked automatic cold archiving. */
  private lastColdArchiveAt = new Map<string, number>();
  /** Teams with a background cold compaction queued. */
  private pendingCompactions = new Set<string>();
  /** Teams whose keyed events table has a rebuild queued or attempted in this process. */
  private keyRebuilds = new Set<string>();
  /** Teams whose events key rebuild was rejected by transient 503 backpressure and should retry. */
  private pendingKeyRebuilds = new Set<string>();
  /** Teams whose indexed sessions table has a rebuild queued or attempted in this process. */
  private sessionRebuilds = new Set<string>();
  /** Teams whose sessions index rebuild was rejected by transient 503 backpressure and should retry. */
  private pendingSessionRebuilds = new Set<string>();
  /** Last wall-clock timestamp when each team's ingest_batches retention was checked. */
  private batchPruneCheckedAt = new Map<string, number>();
	private constructor(
		private instance: DuckDBInstance,
		private connection: DuckDBConnection,
		private dir: string,
		private maxAttached: number,
		private storagePath: (alias: string) => string,
		private storageOptions: StorageOptions,
		private maxPending: number,
		private cacheOptions: { dedupBudgetBytes?: number; maxSessions?: number },
		private coldArchiveDays?: number,
		readPoolConnections: DuckDBConnection[] = [],
	) {
		this.defaultRunAndReadAll = connection.runAndReadAll;
		this.readPool = readPoolConnections.map((conn) => ({ conn, busy: false }));
		this.maxReadConcurrency = 1 + this.readPool.length;
	}
	static async open(
		dir: string,
		options: {
			memoryLimit?: string;
			threads?: number;
			maxAttached?: number;
			checkpointThreshold?: string;
			maxTempDirectorySize?: string;
			maxPending?: number;
			dedupCacheBytes?: number;
			sessionCacheMax?: number;
			coldArchiveDays?: number;
			storage?: StorageOptions;
			extensionDirectory?: string;
      migration?: MigrationOptions;
		} = {},
	) {
		const threads = options.threads ?? Math.max(1, Math.min(4, availableParallelism()));
		if (!Number.isInteger(threads) || threads < 1 || threads > 128)
			throw new Error("threads must be 1–128");
		const maxAttached = options.maxAttached ?? 4;
		if (!Number.isInteger(maxAttached) || maxAttached < 1 || maxAttached > 64)
			throw new Error("maxAttached must be 1–64");
		const maxPending = options.maxPending ?? 64;
		if (!Number.isInteger(maxPending) || maxPending < 16 || maxPending > 4096)
			throw new Error("maxPending must be 16–4096");
		if (
			options.dedupCacheBytes !== undefined &&
			(!Number.isInteger(options.dedupCacheBytes) ||
				options.dedupCacheBytes < 512 * 1024 ||
				options.dedupCacheBytes > 256 * 1024 * 1024)
		)
			throw new Error("dedupCacheBytes must be 512 KiB–256 MiB");
		if (
			options.sessionCacheMax !== undefined &&
			(!Number.isInteger(options.sessionCacheMax) ||
				options.sessionCacheMax < 10 ||
				options.sessionCacheMax > 5_000_000)
		)
			throw new Error("sessionCacheMax must be 10–5000000");
		if (
			options.coldArchiveDays !== undefined &&
			(!Number.isInteger(options.coldArchiveDays) ||
				options.coldArchiveDays < 1 ||
				options.coldArchiveDays > 3650)
		)
			throw new Error("coldArchiveDays must be 1–3650");
		dir = resolve(dir);
		mkdirSync(dir, { recursive: true });
		mkdirSync(resolve(dir, "spill"), { recursive: true });
		// The persistent owner catalog also holds a native DuckDB exclusive writer lock for this directory.
		const instance = await DuckDBInstance.create(resolve(dir, "owner.duckdb"), {
			memory_limit: options.memoryLimit || "256MB",
			threads: String(threads),
			temp_directory: resolve(dir, "spill"),
			max_temp_directory_size: options.maxTempDirectorySize || "2GB",
			enable_external_access: "true",
			...(options.checkpointThreshold ? { checkpoint_threshold: options.checkpointThreshold } : {}),
			...(options.extensionDirectory ? { extension_directory: resolve(options.extensionDirectory) } : {}),
		});
		let connection: DuckDBConnection | undefined;
		const readConnections: DuckDBConnection[] = [];
		try {
			connection = await instance.connect();
			const storageOptions = options.storage || { backend: 'local' as const };
			const storagePath = await initializeStorage(connection, dir, storageOptions);
			// Open bounded read-only pool connections on the same DuckDBInstance so concurrent
			// dashboard report cards execute in parallel under MVCC while writes stay strictly serialized.
			const extraReaders = Math.max(0, Math.min(3, threads - 1));
			for (let i = 0; i < extraReaders; i++) {
				readConnections.push(await instance.connect());
			}
			const store = new AnalyticsStore(instance, connection, dir, maxAttached, storagePath, storageOptions, maxPending, {
				dedupBudgetBytes: options.dedupCacheBytes,
				maxSessions: options.sessionCacheMax,
			}, options.coldArchiveDays, readConnections);
      if (options.migration) store.nativeMigration = new NativeMigration(connection, instance, dir, options.migration, fn => store.serial(fn));
      return store;
		} catch (error) {
			let incomplete = false;
			for (const rc of readConnections) { try { rc.closeSync(); } catch { incomplete = true; } }
			try { connection?.closeSync(); } catch { incomplete = true; }
			try { instance.closeSync(); } catch { incomplete = true; }
			if (incomplete) throw new RuntimeCleanupError();
			throw error;
		}
	}
	private getTeamCache(db: string): TeamIngestCache {
		let cache = this.teamCaches.get(db);
		if (!cache) {
			cache = createTeamIngestCache(this.cacheOptions);
			this.teamCaches.set(db, cache);
		}
		return cache;
	}
	private invalidateTeamCache(db: string, preserveRollup = false) {
		this.teamCaches.delete(db);
		this.siteFacts.delete(db);
		this.publishedImports.delete(db);
		if (!preserveRollup) this.rollupStates.delete(db);
		for (const [k, entry] of this.totalsCache) if (entry.team === db) this.totalsCache.delete(k);
		for (const [k, entry] of this.coalescedBreakdowns) if (entry.team === db) this.coalescedBreakdowns.delete(k);
	}
	private async getPublishedImportFiles(db: string, siteId: string, conn: DuckDBConnection = this.connection): Promise<Row[]> {
		const useCache = this.isConnectionUnpatched();
		let teamMap = useCache ? this.publishedImports.get(db) : undefined;
		const cached = teamMap?.get(siteId);
		if (cached !== undefined) {
			teamMap!.delete(siteId);
			teamMap!.set(siteId, cached);
			return cached;
		}
		const rows = await this.rowsOn(
			conn,
			`SELECT m.id,m.source,m.timezone,f.filename,f.dataset,f.columns_json,
      epoch_ms(timezone(m.timezone,CAST(f.start_date AS TIMESTAMP))) start_at,
      epoch_ms(timezone(m.timezone,CAST(f.end_date AS TIMESTAMP)+INTERVAL '1 day')) end_at
      FROM ${db}.import_manifests m JOIN ${db}.import_files f ON f.import_id=m.id
      WHERE m.site_id=? AND m.state='published' ORDER BY start_at,m.id,f.filename`,
			[siteId],
		);
		if (useCache) {
			if (!teamMap) {
				teamMap = new Map();
				this.publishedImports.set(db, teamMap);
			}
			teamMap.delete(siteId);
			teamMap.set(siteId, rows);
			while (teamMap.size > MAX_SITE_FACTS_PER_TEAM) {
				teamMap.delete(teamMap.keys().next().value!);
			}
		}
		return rows;
	}
	private getTeamSiteFactsMap(db: string): Map<string, SiteReadFacts> {
		let map = this.siteFacts.get(db);
		if (!map) {
			map = new Map();
			this.siteFacts.set(db, map);
		}
		return map;
	}
	private setSiteFactsEntry(db: string, siteId: string, facts: SiteReadFacts) {
		const map = this.getTeamSiteFactsMap(db);
		map.delete(siteId);
		map.set(siteId, facts);
		while (map.size > MAX_SITE_FACTS_PER_TEAM) {
			map.delete(map.keys().next().value!);
		}
	}
	private peekSiteFactsEntry(db: string, siteId: string): SiteReadFacts | undefined {
		const map = this.siteFacts.get(db);
		const entry = map?.get(siteId);
		if (entry && map) {
			map.delete(siteId);
			map.set(siteId, entry);
		}
		return entry;
	}
	private async getSiteFactsEntry(db: string, siteId: string, conn: DuckDBConnection = this.connection): Promise<SiteReadFacts> {
		const cached = this.peekSiteFactsEntry(db, siteId);
		if (cached) return { ...cached };
		const fullReadDb = this.readScope(db);
		const pruned = buildPrunedTableSources(db, this.coldMeta.get(db), undefined, undefined, siteId);
		const eventsSource = pruned?.events ?? `${fullReadDb}.events`;
		const row = (await this.rowsOn(
			conn,
			`SELECT
				min(received_at) FILTER(WHERE ${excludeNonTrafficSQL()}) first_all,
				max(received_at) FILTER(WHERE ${excludeNonTrafficSQL()}) last_all,
				min(received_at) FILTER(WHERE source_id='native' AND ${excludeNonTrafficSQL()}) first_native,
				max(received_at) FILTER(WHERE source_id='native' AND ${excludeNonTrafficSQL()}) last_native,
				bool_or(revenue_amount IS NOT NULL OR revenue_reporting_amount IS NOT NULL) has_revenue,
				bool_or(name='engagement') has_engagement
			FROM ${eventsSource} WHERE site_id=?`,
			[siteId],
		))[0];
		const toNum = (v: unknown): number | null => {
			if (v == null) return null;
			const n = Number(v);
			return Number.isFinite(n) && Math.abs(n) <= Number.MAX_SAFE_INTEGER ? n : null;
		};
		const facts: SiteReadFacts = {
			firstAllAt: toNum(row?.first_all),
			lastAllAt: toNum(row?.last_all),
			firstNativeAt: toNum(row?.first_native),
			lastNativeAt: toNum(row?.last_native),
			hasRevenue: Boolean(row?.has_revenue),
			hasEngagement: Boolean(row?.has_engagement),
		};
		this.setSiteFactsEntry(db, siteId, facts);
		return { ...facts };
	}
	private applyIngestedSiteFacts(db: string, committed: readonly CommittedSiteFact[]) {
		const map = this.siteFacts.get(db);
		if (!map || !map.size || !committed.length) return;
		for (let i = 0; i < committed.length; i++) {
			const e = committed[i]!;
			const facts = map.get(e.siteId);
			if (!facts) continue;
			if (e.name === "engagement") facts.hasEngagement = true;
			if (!NON_TRAFFIC_SET.has(e.name)) {
				const ts = e.receivedAt;
				if (facts.firstAllAt === null || ts < facts.firstAllAt) facts.firstAllAt = ts;
				if (facts.lastAllAt === null || ts > facts.lastAllAt) facts.lastAllAt = ts;
				if (facts.firstNativeAt === null || ts < facts.firstNativeAt) facts.firstNativeAt = ts;
				if (facts.lastNativeAt === null || ts > facts.lastNativeAt) facts.lastNativeAt = ts;
			}
			if (e.hasRevenue) facts.hasRevenue = true;
		}
	}
	/** Detach AsyncLocalStorage so fire-and-forget maintenance never inherits an HTTP request's signal or Server-Timing. */
	private scheduleBackground(operation: () => Promise<void>, teamId?: string): Promise<void> {
		return this.request.run({}, () => this.serial(operation, "background", teamId));
	}
	/**
	 * Resolves the read catalog/schema for queries over `[rangeStart, ...)`:
	 * returns `${db}.tiered` (hot + cold Parquet UNION ALL views) ONLY when cold partitions exist
	 * and overlap the query window, else `${db}` directly with zero view overhead.
	 */
	private readScope(db: string, rangeStart?: number): string {
		const meta = this.coldMeta.get(db);
		if (!meta || (!meta.hasColdEvents && !meta.hasColdSessions)) return db;
		if (
			rangeStart !== undefined &&
			rangeStart - SESSION_WINDOW_MS > Math.max(meta.maxColdEventTs, meta.maxColdSessionTs)
		) {
			return db;
		}
		return `${db}.tiered`;
	}
	private queueColdCompaction(alias: string, teamId: string) {
		if (this.pendingCompactions.has(alias)) return;
		this.pendingCompactions.add(alias);
		let shouldContinue = false;
		this.scheduleBackground(async () => {
			if (this.closed) return;
			const db = await this.catalog(teamId);
			if (this.nativeMigration) {
				try { await this.nativeMigration.fence(db); }
				catch { return; }
			}
			try {
				const res = await compactColdPartitionsImpl(this.connection, db, this.dir, this.storageOptions);
				this.coldMeta.set(db, res.meta);
				if (res.compacted + res.dropped > 0) {
					await dropSessionRollup(this.connection, db);
					this.rollupStates.delete(db);
				}
				// Only immediately chain another pass when this pass actually made progress.
				shouldContinue = res.compacted + res.dropped > 0 && res.meta.pendingCompactions > 0;
			} catch (err) {
				this.coldMeta.set(db, await rebuildTieredViews(this.connection, db, this.dir).catch(() => this.coldMeta.get(db) ?? { hasColdEvents: false, hasColdSessions: false, maxColdEventTs: -Infinity, maxColdSessionTs: -Infinity, pendingCompactions: 0 }));
				await dropSessionRollup(this.connection, db);
				this.rollupStates.delete(db);
				throw err;
			}
		}, teamId)
			.catch((error) => console.warn(`Cold compaction failed for ${alias}: ${error instanceof Error ? error.message : String(error)}`))
			.finally(() => {
				this.pendingCompactions.delete(alias);
				if (!this.closed && shouldContinue) this.queueColdCompaction(alias, teamId);
			});
	}
	private queueColdArchive(alias: string, teamId: string, hotRetentionDays: number) {
		this.scheduleBackground(async () => {
			if (this.closed) return;
			const db = await this.catalog(teamId);
			if (this.nativeMigration) {
				try { await this.nativeMigration.fence(db); }
				catch { return; }
			}
			try {
				const { result, meta } = await archiveColdDaysImpl(this.connection, db, this.dir, this.storageOptions, {
					hotRetentionDays,
					maxDaysPerRun: 7,
				});
				this.coldMeta.set(db, meta);
				if (result.archivedEvents + result.archivedSessions > 0) {
					// Preserve rollupStates across cold archiving so subsequent ingestMany keeps syncing incrementally.
					this.invalidateTeamCache(db, true);
				}
			} catch (err) {
				const meta = await rebuildTieredViews(this.connection, db, this.dir).catch(() => undefined);
				if (meta) this.coldMeta.set(db, meta);
				this.invalidateTeamCache(db);
				throw err;
			}
		}, teamId).catch((error) =>
			console.warn(`Cold archive failed for ${alias}: ${error instanceof Error ? error.message : String(error)}`),
		);
	}
	/** Run report work for one HTTP request; an aborted request leaves the queue or interrupts its query. */
	withSignal<T>(signal: AbortSignal | undefined, operation: () => Promise<T>, timing?: RequestTiming): Promise<T> {
		return this.request.run({ signal, timing }, operation);
	}
	/**
	 * Still one connection and one operation at a time. Constant-size reads (health,
	 * current visitors) run first, then priority hero reads (overview card/totals, which
	 * also warm `totalsCache`), then other interactive reports, queued writes and
	 * background work. Aged reads (>= `aging.read` ms), writes (>= `aging.write` ms),
	 * and background work (>= `aging.background` ms) cannot starve. Aborted reads leave
	 * the queue or are interrupted.
	 */
	private isConnectionUnpatched(): boolean {
		return this.connection.runAndReadAll === this.defaultRunAndReadAll;
	}
	private acquireReadSlot(): { conn: DuckDBConnection; release: () => void } | null {
		if (!this.primaryBusy) {
			this.primaryBusy = true;
			return { conn: this.connection, release: () => { this.primaryBusy = false; } };
		}
		if (!this.isConnectionUnpatched()) return null;
		for (let i = 0; i < this.readPool.length; i++) {
			const slot = this.readPool[i]!;
			if (!slot.busy) {
				slot.busy = true;
				return { conn: slot.conn, release: () => { slot.busy = false; } };
			}
		}
		return null;
	}
	private serial<T>(
		operation: (job: Job) => Promise<T>,
		kind: Lane = "write",
		teamId?: string,
	): Promise<T> {
		if (this.closed) return Promise.reject(new HttpError(503, "Analytics store is closed"));
		if (this.pending >= this.maxPending) return Promise.reject(new HttpError(503, "Analytics is busy"));
		const store = this.request.getStore();
		const signal = kind === "read" || kind === "priority" || kind === "light" ? store?.signal : undefined;
		const timing = store?.timing;
		if (signal?.aborted) { this.cancelled++; return Promise.reject(new HttpError(499, "Analytics request cancelled")); }
		this.pending++;
		const team = teamId ? teamAlias(teamId) : undefined;
		return new Promise<T>((resolve, reject) => {
			const job: Job = { kind, team, queuedAt: performance.now(), signal, timing, run: () => operation(job) as Promise<unknown>, resolve: resolve as (v: unknown) => void, reject };
			if (signal) {
				job.abort = () => {
					if (this.running === job) { job.interrupted = true; this.interrupted++; this.connection.interrupt(); return; }
					const lane = this.lanes[kind], index = lane.indexOf(job);
					if (index < 0) return;
					lane.splice(index, 1); this.pending--; this.cancelled++;
					reject(new HttpError(499, "Analytics request cancelled"));
					this.settle();
				};
				signal.addEventListener("abort", job.abort, { once: true });
			}
			this.lanes[kind].push(job);
			this.drain();
		});
	}
	/**
	 * Schedules an interactive read-only query that may execute concurrently across the bounded
	 * read connection pool on the same DuckDBInstance once its team catalog is attached.
	 * Falls back to exclusive execution when the catalog is not yet attached (so ATTACH/DETACH
	 * never races with concurrent readers) or when a test spies on `this.connection`.
	 */
	private readConcurrent<T>(
		teamId: string,
		operation: (conn: DuckDBConnection, db: string) => Promise<T>,
		breakdownMeta?: QueuedBreakdownMeta,
	): Promise<T> {
		if (this.closed) return Promise.reject(new HttpError(503, "Analytics store is closed"));
		if (this.pending >= this.maxPending) return Promise.reject(new HttpError(503, "Analytics is busy"));
		const store = this.request.getStore();
		const signal = store?.signal;
		const timing = store?.timing;
		if (signal?.aborted) { this.cancelled++; return Promise.reject(new HttpError(499, "Analytics request cancelled")); }
		this.pending++;
		const alias = teamAlias(teamId);
		return new Promise<T>((resolve, reject) => {
			let assignedConn: DuckDBConnection | undefined;
			const job: Job = {
				kind: "read",
				team: alias,
				concurrent: true,
				breakdownMeta,
				queuedAt: performance.now(),
				signal,
				timing,
				run: async (conn) => {
					assignedConn = conn;
					const db = this.attached.has(alias) ? this.touchAttached(alias) : await this.catalog(teamId);
					return operation(conn, db);
				},
				resolve: resolve as (v: unknown) => void,
				reject,
			};
			if (signal) {
				job.abort = () => {
					if (this.running === job || this.activeReaders.has(job)) {
						job.interrupted = true;
						this.interrupted++;
						(assignedConn ?? this.connection).interrupt();
						return;
					}
					const lane = this.lanes.read, index = lane.indexOf(job);
					if (index < 0) return;
					lane.splice(index, 1); this.pending--; this.cancelled++;
					reject(new HttpError(499, "Analytics request cancelled"));
					this.settle();
				};
				signal.addEventListener("abort", job.abort, { once: true });
			}
			this.lanes.read.push(job);
			this.drain();
		});
	}
	private touchAttached(alias: string): string {
		const teamId = this.attached.get(alias);
		if (teamId !== undefined) {
			this.attached.delete(alias);
			this.attached.set(alias, teamId);
			if (this.pendingKeyRebuilds.has(alias)) this.queueKeyRebuild(alias, teamId);
			if (this.pendingSessionRebuilds.has(alias)) this.queueSessionsRebuild(alias, teamId);
		}
		return alias;
	}
	private canRunConcurrent(job: Job): boolean {
		return Boolean(job.concurrent && job.team && this.attached.has(job.team) && this.isConnectionUnpatched() && this.maxReadConcurrency > 1);
	}
	private hasHigherPriorityPending(): boolean {
		const now = performance.now(), { light, priority, write, background } = this.lanes;
		if (this.closed) return true;
		if (light.length || priority.length) return true;
		if (write[0] && now - write[0].queuedAt >= this.aging.write) return true;
		if (background[0] && now - background[0].queuedAt >= this.aging.background) return true;
		return false;
	}
	private next(): Job | undefined {
		const now = performance.now(), { light, priority, read, write, background } = this.lanes;
		if (write[0] && now - write[0].queuedAt >= this.aging.write) return write.shift();
		if (background[0] && now - background[0].queuedAt >= this.aging.background) return background.shift();
		if (light.length) return light.shift();
		// Give hero priority reads a bounded `aging.read` head start over normal reads via virtual
		// deadline comparison so neither concurrent bursts nor sustained load can starve either lane.
		if (read[0] && priority[0] && read[0].queuedAt + this.aging.read <= priority[0].queuedAt) {
			return read.shift();
		}
		return priority.shift() ?? read.shift() ?? write.shift() ?? background.shift();
	}
	private startConcurrentReader(job: Job, slot: { conn: DuckDBConnection; release: () => void }) {
		this.activeReaders.add(job);
		const startedAt = performance.now();
		if (job.timing) job.timing.waitMs += Math.max(0, startedAt - job.queuedAt);
		void (async () => {
			try {
				const value = await job.run(slot.conn);
				if (job.interrupted || job.signal?.aborted) {
					job.reject(new HttpError(499, "Analytics request cancelled"));
				} else {
					job.resolve(value);
				}
			}
			catch (error) { job.reject(job.interrupted || job.signal?.aborted ? new HttpError(499, "Analytics request cancelled") : error); }
			finally {
				if (job.timing) job.timing.execMs += Math.max(0, performance.now() - startedAt);
				if (job.abort) job.signal!.removeEventListener("abort", job.abort);
				slot.release();
				this.activeReaders.delete(job);
				this.pending--;
				this.drain();
			}
		})();
	}
	private drain() {
		if (this.running) return;
		if (this.activeReaders.size > 0) {
			// Admit additional concurrent read-only jobs while no higher-priority exclusive work waits.
			while (
				this.activeReaders.size < this.maxReadConcurrency &&
				!this.hasHigherPriorityPending() &&
				this.lanes.read.length > 0 &&
				this.canRunConcurrent(this.lanes.read[0]!)
			) {
				const slot = this.acquireReadSlot();
				if (!slot) break;
				const nextRead = this.lanes.read.shift()!;
				this.startConcurrentReader(nextRead, slot);
			}
			return;
		}
		const job = this.next();
		if (!job) return this.settle();
		if (this.canRunConcurrent(job)) {
			const slot = this.acquireReadSlot();
			if (slot) {
				this.startConcurrentReader(job, slot);
				// Fill remaining read pool slots immediately if sibling reads are already queued.
				while (
					this.activeReaders.size < this.maxReadConcurrency &&
					!this.hasHigherPriorityPending() &&
					this.lanes.read.length > 0 &&
					this.canRunConcurrent(this.lanes.read[0]!)
				) {
					const extra = this.acquireReadSlot();
					if (!extra) break;
					this.startConcurrentReader(this.lanes.read.shift()!, extra);
				}
				return;
			}
		}
		this.running = job;
		this.primaryBusy = true;
		const startedAt = performance.now();
		if (job.timing) job.timing.waitMs += Math.max(0, startedAt - job.queuedAt);
		void (async () => {
			try {
				const value = await job.run(this.connection);
				if (job.interrupted || job.signal?.aborted) {
					job.reject(new HttpError(499, "Analytics request cancelled"));
				} else {
					job.resolve(value);
				}
			}
			catch (error) { job.reject(job.interrupted || job.signal?.aborted ? new HttpError(499, "Analytics request cancelled") : error); }
			finally {
				if (job.timing) job.timing.execMs += Math.max(0, performance.now() - startedAt);
				if (job.abort) job.signal!.removeEventListener("abort", job.abort);
				if (job.kind === "write" || job.kind === "background") {
					if (job.team && job.touchedRanges) {
						// Site- and time-range-scoped invalidation: live ingestion for site A today
						// never wipes cached denominators/breakdowns for other sites or closed historical ranges.
						if (job.touchedRanges.size > 0) {
							for (const [k, entry] of this.totalsCache) {
								if (entry.team !== job.team) continue;
								const range = job.touchedRanges.get(entry.siteId);
								if (range && entry.start <= range.maxTs + SESSION_WINDOW_MS && entry.end >= range.minTs - SESSION_WINDOW_MS) {
									this.totalsCache.delete(k);
								}
							}
							for (const [k, entry] of this.coalescedBreakdowns) {
								if (entry.team !== job.team) continue;
								const range = job.touchedRanges.get(entry.siteId);
								if (range && entry.start <= range.maxTs + SESSION_WINDOW_MS && entry.end >= range.minTs - SESSION_WINDOW_MS) {
									this.coalescedBreakdowns.delete(k);
								}
							}
						}
					} else if (job.team) {
						const next = (this.writesByTeam.get(job.team) ?? 0) + 1;
						this.writesByTeam.delete(job.team);
						this.writesByTeam.set(job.team, next);
						if (this.writesByTeam.size > 4096) {
							const oldest = this.writesByTeam.keys().next().value!;
							this.writesByTeam.delete(oldest);
							for (const [k, entry] of this.totalsCache) if (entry.team === oldest) this.totalsCache.delete(k);
							for (const [k, entry] of this.coalescedBreakdowns) if (entry.team === oldest) this.coalescedBreakdowns.delete(k);
						}
						for (const [k, entry] of this.totalsCache) if (entry.team === job.team) this.totalsCache.delete(k);
						for (const [k, entry] of this.coalescedBreakdowns) if (entry.team === job.team) this.coalescedBreakdowns.delete(k);
					} else {
						this.globalWrites++;
						this.totalsCache.clear();
						this.coalescedBreakdowns.clear();
						this.siteFacts.clear();
						this.publishedImports.clear();
						for (const cache of this.teamCaches.values()) cache.coverage.invalidate();
					}
				}
				this.running = undefined;
				this.primaryBusy = false;
				this.pending--;
				this.drain();
			}
		})();
	}
	private settle() {
		if (this.running || this.activeReaders.size > 0 || Object.values(this.lanes).some(lane => lane.length)) return;
		for (const resolve of this.idle.splice(0)) resolve();
	}
	/**
	 * Identical denominators within one page share a single computation. A cached value is
	 * only reused while no write or migration operation for that team has completed since
	 * it was computed, so writes to another team never evict this team's totals.
	 */
	private totalsScopedKey(db: string, key: string): string {
		const writes = this.writesByTeam.get(db) ?? 0;
		return `${db}:${this.globalWrites}:${writes}:${key}`;
	}
	private awaitWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
		if (!signal) return promise;
		if (signal.aborted) return Promise.reject(new HttpError(499, "Analytics request cancelled"));
		return new Promise<T>((resolve, reject) => {
			const onAbort = () => reject(new HttpError(499, "Analytics request cancelled"));
			signal.addEventListener("abort", onAbort, { once: true });
			promise.then(
				(value) => {
					signal.removeEventListener("abort", onAbort);
					resolve(value);
				},
				(err) => {
					signal.removeEventListener("abort", onAbort);
					reject(err);
				},
			);
		});
	}
	private sharedTotalsFor(db: string, q: Pick<ReportRequest, "siteId" | "start" | "end">): SharedTotals {
		return (key, compute) => {
			const signal = this.request.getStore()?.signal;
			const scoped = this.totalsScopedKey(db, key);
			let entry = this.totalsCache.get(scoped);
			if (entry) {
				this.totalsCache.delete(scoped);
				this.totalsCache.set(scoped, entry);
				this.totalHits++;
				return this.awaitWithAbort(entry.promise, signal).then(
					(value) => structuredClone(value),
					(err) => {
						if (signal?.aborted || (err instanceof HttpError && err.status === 499)) {
							throw new HttpError(499, "Analytics request cancelled");
						}
						// Another concurrent reader's abort/timeout rejected the shared promise; compute cleanly on our own connection.
						return compute().then((v) => structuredClone(v));
					},
				);
			}
			const promise = compute();
			const cached: CachedTotalsEntry = { promise, team: db, siteId: q.siteId, start: q.start, end: q.end };
			promise.catch(() => {
				if (this.totalsCache.get(scoped) === cached) this.totalsCache.delete(scoped);
			});
			this.totalsCache.set(scoped, cached);
			while (this.totalsCache.size > 64) {
				this.totalsCache.delete(this.totalsCache.keys().next().value!);
			}
			return this.awaitWithAbort(promise, signal).then((value) => structuredClone(value));
		};
	}
	private reportScopeKey(db: string, q: ReportRequest): string {
		return JSON.stringify([
			db,
			q.siteId,
			q.start,
			q.end,
			q.timezone,
			q.interval ?? null,
			q.includeImported ?? null,
			q.filters ?? [],
			q.goalDefinitions ?? [],
			q.reportingCurrency ?? null,
			q.exchangeRates ?? null,
		]);
	}
	private breakdownScopedKey(db: string, scopeKey: string, dimension: ReportDimension, limit: number, search: string, offset: number, order: BreakdownOrder): string {
		return `${this.totalsScopedKey(db, scopeKey)}:${JSON.stringify([dimension, limit, offset, order.sort, order.direction, search])}`;
	}
	private putCoalescedBreakdown(key: string, report: DimensionReport, db: string, q: Pick<ReportRequest, "siteId" | "start" | "end">) {
		this.coalescedBreakdowns.delete(key);
		this.coalescedBreakdowns.set(key, { report, team: db, siteId: q.siteId, start: q.start, end: q.end });
		while (this.coalescedBreakdowns.size > 128) {
			this.coalescedBreakdowns.delete(this.coalescedBreakdowns.keys().next().value!);
		}
	}
	private queueSessionRollupBuild(alias: string, teamId: string) {
		if (this.rollupBuilds.has(alias) || this.closed) return;
		if ((this.rollupBackoffUntil.get(alias) ?? 0) > Date.now()) return;
		this.rollupBuilds.add(alias);
		this.scheduleBackground(async () => {
			if (this.closed) return;
			const db = await this.catalog(teamId);
			if (!this.isConnectionUnpatched() || this.nativeMigration?.pinned.has(db)) return;
			const timer = setTimeout(() => this.connection.interrupt(), 60_000);
			try {
				const state = await ensureSessionRollup(this.connection, db, this.readScope(db), this.coldMeta.get(db));
				this.rollupStates.set(db, state);
				this.rollupBackoffUntil.delete(db);
			} catch (error) {
				this.rollupBackoffUntil.set(db, Date.now() + ROLLUP_BACKOFF_MS);
				throw error;
			} finally {
				clearTimeout(timer);
			}
		}, teamId)
			.catch((error) =>
				console.warn(`Background session rollup build failed for ${alias}: ${error instanceof Error ? error.message : String(error)}`),
			)
			.finally(() => {
				this.rollupBuilds.delete(alias);
			});
	}
	private async ensureRollupFor(db: string, teamId: string): Promise<SessionRollupState | undefined> {
		if (!this.isConnectionUnpatched() || this.nativeMigration?.pinned.has(db)) return undefined;
		const cached = this.rollupStates.get(db);
		if (cached) return cached;
		if ((this.rollupBackoffUntil.get(db) ?? 0) > Date.now()) return undefined;
		const coldMeta = this.coldMeta.get(db);
		const wm = await currentRollupWatermark(this.connection, db, coldMeta);
		if (wm.sessionCount < MIN_SESSIONS_FOR_ROLLUP) {
			const state: SessionRollupState = {
				ready: false,
				hasSessionless: false,
				hasNonNative: false,
				hasMixedAttr: false,
				hasMultiVisitor: false,
				hasOrphanedSessions: false,
				...wm,
			};
			this.rollupStates.set(db, state);
			return state;
		}
		const existing = await loadExistingSessionRollup(this.connection, db, coldMeta, wm);
		if (existing) {
			this.rollupStates.set(db, existing);
			return existing;
		}
		// Never block interactive 15s requests on large, cold-tiered, or S3 all-time scans:
		// build the rollup in the detached background lane and serve the current request via raw SQL.
		if (this.storageOptions.backend === "s3" || coldMeta?.hasColdEvents || wm.sessionCount > ROLLUP_SYNC_MAX_SESSIONS) {
			this.queueSessionRollupBuild(db, teamId);
			return undefined;
		}
		try {
			const state = await ensureSessionRollup(this.connection, db, this.readScope(db), coldMeta, wm);
			this.rollupStates.set(db, state);
			this.rollupBackoffUntil.delete(db);
			return state;
		} catch (error) {
			if (this.request.getStore()?.signal?.aborted) throw error;
			this.rollupBackoffUntil.set(db, Date.now() + ROLLUP_BACKOFF_MS);
			console.warn(`Session rollup build fell back to raw query for ${db}: ${error instanceof Error ? error.message : String(error)}`);
			return undefined;
		}
	}
	private reports(db: string, q: ReportRequest, readDb = db, conn: DuckDBConnection = this.connection, allowCoalesce = false) {
		const coldMeta = this.coldMeta.get(db);
		const tableSources = buildPrunedTableSources(db, coldMeta, q.start, q.end, q.siteId);
		const scopeKey = allowCoalesce ? this.reportScopeKey(db, q) : "";
		const sessionRollup = this.isConnectionUnpatched() ? this.rollupStates.get(db) : undefined;
		return new HistoryReports(conn, readDb, q, {
			tableSources,
			sessionRollup,
			rollupDb: db,
			getPublishedFiles: () => this.getPublishedImportFiles(db, q.siteId, conn),
			boundaryEventsSource: (winStart, winEnd) =>
				buildPrunedTableSources(db, coldMeta, winStart, winEnd, q.siteId)?.events ?? `${this.readScope(db, winStart)}.events`,
			totals: this.sharedTotalsFor(db, q),
			peekTotals: (key) => {
				const signal = this.request.getStore()?.signal;
				const scoped = this.totalsScopedKey(db, key);
				const entry = this.totalsCache.get(scoped);
				if (!entry) return undefined;
				this.totalsCache.delete(scoped);
				this.totalsCache.set(scoped, entry);
				this.totalHits++;
				return this.awaitWithAbort(entry.promise, signal).then((value) => structuredClone(value));
			},
			putTotals: (key, value) => {
				const scoped = this.totalsScopedKey(db, key);
				const entry: CachedTotalsEntry = { promise: Promise.resolve(structuredClone(value)), team: db, siteId: q.siteId, start: q.start, end: q.end };
				this.totalsCache.delete(scoped);
				this.totalsCache.set(scoped, entry);
				while (this.totalsCache.size > 64) {
					this.totalsCache.delete(this.totalsCache.keys().next().value!);
				}
			},
			getSiteFacts: () => this.getSiteFactsEntry(db, q.siteId, conn),
			peekSiteFacts: () => this.peekSiteFactsEntry(db, q.siteId),
			...(allowCoalesce
				? {
						coalesceBreakdowns: (): CoalescedBreakdownSpec[] => {
							const specs: CoalescedBreakdownSpec[] = [];
							const seen = new Set<string>();
							for (let i = 0; i < this.lanes.read.length; i++) {
								const meta = this.lanes.read[i]!.breakdownMeta;
								if (!meta || meta.scopeKey !== scopeKey) continue;
								// Recompute key at overviewCard execution time so intervening writes never cause stale-key misses.
								const freshKey = this.breakdownScopedKey(db, scopeKey, meta.dimension, meta.limit, meta.search, meta.offset, meta.order);
								if (seen.has(freshKey) || this.coalescedBreakdowns.has(freshKey)) continue;
								seen.add(freshKey);
								specs.push({
									dimension: meta.dimension,
									limit: meta.limit,
									search: meta.search,
									offset: meta.offset,
									order: meta.order,
									onResult: (report) => this.putCoalescedBreakdown(freshKey, report, db, q),
								});
							}
							return specs;
						},
					}
				: {}),
		});
	}
	private async rowsOn(conn: DuckDBConnection, sql: string, values: DuckDBValue[] = []): Promise<Row[]> {
		const reader = await conn.runAndReadAll(sql, values);
		return reader.getRowObjectsJson() as Row[];
	}
	private async rows(sql: string, values: DuckDBValue[] = []): Promise<Row[]> {
		return this.rowsOn(this.connection, sql, values);
	}
	/**
	 * Rebuilds an events table that still has the old primary key as background work.
	 * It never runs inside a request, so a cancelled read cannot interrupt and roll it
	 * back, and interactive reads and queued writes go first. If it fails, the keyed
	 * table stays in use (it is still valid, only larger) and the next process start
	 * retries. It is deferred while a native migration is active for the team.
	 */
	private queueKeyRebuild(alias: string, teamId: string) {
		if (this.keyRebuilds.has(alias)) return;
		this.keyRebuilds.add(alias);
		this.pendingKeyRebuilds.delete(alias);
		this.scheduleBackground(async () => {
			if (this.closed) return;
			const db = await this.catalog(teamId);
			if (this.nativeMigration) {
				try { await this.nativeMigration.fence(db); }
				catch { console.warn(`Events key rebuild deferred for ${db} until restart: native migration is active`); return; }
			}
			const started = performance.now(), copied = await dropEventsPrimaryKey(this.connection, db);
			if (copied !== null) {
				this.teamCaches.get(db)?.tablePlans.clear();
				console.info(`Rebuilt events without primary key for ${db}: ${copied} rows in ${Math.round(performance.now() - started)} ms`);
			}
		}, teamId).catch(error => {
			if (error instanceof HttpError && error.status === 503 && !this.closed) {
				this.keyRebuilds.delete(alias);
				this.pendingKeyRebuilds.add(alias);
			}
			console.warn(`Events key rebuild failed for ${alias}; the keyed table stays in use until restart: ${error instanceof Error ? error.message : String(error)}`);
		});
	}
	/**
	 * Rebuilds a sessions table that still carries a primary key or secondary ART index
	 * as background work, deferred while a native migration is active for the team.
	 */
	private queueSessionsRebuild(alias: string, teamId: string) {
		if (this.sessionRebuilds.has(alias)) return;
		this.sessionRebuilds.add(alias);
		this.pendingSessionRebuilds.delete(alias);
		this.scheduleBackground(async () => {
			if (this.closed) return;
			const db = await this.catalog(teamId);
			if (this.nativeMigration) {
				try { await this.nativeMigration.fence(db); }
				catch { console.warn(`Sessions index rebuild deferred for ${db} until restart: native migration is active`); return; }
			}
			const started = performance.now(), copied = await dropSessionsIndexes(this.connection, db);
			if (copied !== null) {
				this.teamCaches.get(db)?.tablePlans.clear();
				console.info(`Rebuilt sessions without indexes for ${db}: ${copied} rows in ${Math.round(performance.now() - started)} ms`);
			}
		}, teamId).catch(error => {
			if (error instanceof HttpError && error.status === 503 && !this.closed) {
				this.sessionRebuilds.delete(alias);
				this.pendingSessionRebuilds.add(alias);
			}
			console.warn(`Sessions index rebuild failed for ${alias}; the indexed table stays in use until restart: ${error instanceof Error ? error.message : String(error)}`);
		});
	}
	private queueIngestBatchPrune(alias: string, teamId: string) {
		this.scheduleBackground(async () => {
			if (this.closed) return;
			const db = await this.catalog(teamId);
			if (this.nativeMigration) {
				try { await this.nativeMigration.fence(db); }
				catch { return; }
			}
			const removed = await pruneIngestBatches(this.connection, db);
			if (removed > 0) console.info(`Pruned ${removed} expired ingest_batches rows for ${db}`);
		}, teamId).catch(error =>
			console.warn(`Ingest batch prune failed for ${alias}: ${error instanceof Error ? error.message : String(error)}`));
	}
	private async catalog(teamId: string): Promise<string> {
		const alias = teamAlias(teamId);
		if (this.attached.has(alias)) {
			this.attached.delete(alias);
			this.attached.set(alias, teamId);
			if (this.pendingKeyRebuilds.has(alias)) this.queueKeyRebuild(alias, teamId);
			if (this.pendingSessionRebuilds.has(alias)) this.queueSessionsRebuild(alias, teamId);
			return alias;
		}
		if (this.attached.size >= this.maxAttached) {
			const oldest = [...this.attached.keys()].find(key => !this.nativeMigration?.pinned.has(key));
      if (!oldest) throw new HttpError(503, 'Migration snapshots occupy all attached catalogs');
			await this.connection.run(`DETACH ${oldest}`);
			this.attached.delete(oldest);
			this.invalidateTeamCache(oldest);
			this.coldMeta.delete(oldest);
		}
		await this.connection.run(
			`ATTACH ${quote(this.storagePath(alias))} AS ${alias}`,
		);
		try {
      if (this.initialized.has(alias)) {
        if (await hasColdPartitionsTable(this.connection, alias)) {
          this.coldMeta.set(alias, await rebuildTieredViews(this.connection, alias, this.dir));
        }
        if (this.isConnectionUnpatched()) {
          const existingRollup = await loadExistingSessionRollup(this.connection, alias, this.coldMeta.get(alias));
          if (existingRollup) this.rollupStates.set(alias, existingRollup);
        }
        this.attached.set(alias, teamId);
        if (this.pendingKeyRebuilds.has(alias)) this.queueKeyRebuild(alias, teamId);
        if (this.pendingSessionRebuilds.has(alias)) this.queueSessionsRebuild(alias, teamId);
        return alias;
      }
			await this.connection.run(`
        CREATE TABLE IF NOT EXISTS ${alias}.schema_migrations (version INTEGER PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS ${alias}.ingest_batches (id VARCHAR PRIMARY KEY, committed_at BIGINT NOT NULL, event_count INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS ${alias}.events (
          id VARCHAR NOT NULL, site_id VARCHAR NOT NULL, received_at BIGINT NOT NULL, sequence BIGINT NOT NULL,
          visitor_id VARCHAR NOT NULL, session_id VARCHAR NOT NULL, name VARCHAR NOT NULL,
          hostname VARCHAR NOT NULL, pathname VARCHAR NOT NULL, props JSON NOT NULL, interactive BOOLEAN NOT NULL,
          referrer VARCHAR NOT NULL, source VARCHAR NOT NULL, utm_source VARCHAR NOT NULL, utm_medium VARCHAR NOT NULL,
          utm_campaign VARCHAR NOT NULL, utm_content VARCHAR NOT NULL, utm_term VARCHAR NOT NULL,
          browser VARCHAR NOT NULL, os VARCHAR NOT NULL, device VARCHAR NOT NULL, country VARCHAR NOT NULL,
          scroll_depth INTEGER, engagement_time BIGINT NOT NULL, revenue_amount DECIMAL(18,3), revenue_currency VARCHAR,
          order_quality VARCHAR NOT NULL DEFAULT 'received', source_id VARCHAR NOT NULL DEFAULT 'native', import_id VARCHAR
        );
        DROP INDEX IF EXISTS ${alias}.events_site_time;
        CREATE TABLE IF NOT EXISTS ${alias}.sessions (
          id VARCHAR NOT NULL, site_id VARCHAR NOT NULL, visitor_id VARCHAR NOT NULL, latest_visitor_id VARCHAR NOT NULL,
          started_at BIGINT NOT NULL, last_at BIGINT NOT NULL, last_behavior_at BIGINT NOT NULL,
          pageviews BIGINT NOT NULL, events BIGINT NOT NULL, is_bounce BOOLEAN NOT NULL,
          entry_page VARCHAR NOT NULL, exit_page VARCHAR NOT NULL, source VARCHAR NOT NULL
        );
        DROP INDEX IF EXISTS ${alias}.sessions_lookup;
        ALTER TABLE ${alias}.events ADD COLUMN IF NOT EXISTS region VARCHAR DEFAULT '';
        ALTER TABLE ${alias}.events ADD COLUMN IF NOT EXISTS city VARCHAR DEFAULT '';
        ALTER TABLE ${alias}.events ADD COLUMN IF NOT EXISTS latitude DOUBLE;
        ALTER TABLE ${alias}.events ADD COLUMN IF NOT EXISTS longitude DOUBLE;
        ALTER TABLE ${alias}.events ADD COLUMN IF NOT EXISTS region_code VARCHAR DEFAULT '';
        INSERT INTO ${alias}.schema_migrations VALUES (1),(2),(3) ON CONFLICT DO NOTHING;
      `);
			await createImportTables(this.connection, alias);
			await createCeTables(this.connection, alias);
      await createBotTable(this.connection, alias);
      await this.connection.run(`ALTER TABLE ${alias}.sessions ADD COLUMN IF NOT EXISTS attribution JSON;
        INSERT INTO ${alias}.schema_migrations VALUES (6) ON CONFLICT DO NOTHING;`);
      if (await eventsHavePrimaryKey(this.connection, alias)) this.queueKeyRebuild(alias, teamId);
      if (await sessionsHaveIndexes(this.connection, alias)) this.queueSessionsRebuild(alias, teamId);
      if (this.batchPruneCheckedAt.size >= 4096) this.batchPruneCheckedAt.delete(this.batchPruneCheckedAt.keys().next().value!);
      this.batchPruneCheckedAt.set(alias, Date.now());
      if (await hasExpiredIngestBatches(this.connection, alias).catch(() => false)) this.queueIngestBatchPrune(alias, teamId);
      if (this.initialized.size >= 4096) this.initialized.delete(this.initialized.values().next().value!);
      if (this.nativeMigration) await this.nativeMigration.initialize(alias);
      if (await hasColdPartitionsTable(this.connection, alias)) {
        const meta = await rebuildTieredViews(this.connection, alias, this.dir);
        this.coldMeta.set(alias, meta);
        if (meta.pendingCompactions > 0) this.queueColdCompaction(alias, teamId);
      }
      if (this.isConnectionUnpatched()) {
        const existingRollup = await loadExistingSessionRollup(this.connection, alias, this.coldMeta.get(alias));
        if (existingRollup) this.rollupStates.set(alias, existingRollup);
      }
      this.initialized.add(alias);
			this.attached.set(alias, teamId);
			return alias;
		} catch (error) {
			this.attached.delete(alias);
			this.coldMeta.delete(alias);
			await this.connection.run(`DETACH ${alias}`).catch(() => {});
			throw error;
		}
	}
	private async withCe<T>(teamId: string, operation: (store: CeStorage) => Promise<T>, mutates = true): Promise<T> {
		if (typeof teamId !== 'string' || !teamId || teamId.length > 200) throw new HttpError(422, 'Invalid import team');
		return this.serial(async () => {
			const db = await this.catalog(teamId), readDb = this.readScope(db), timer = setTimeout(() => this.connection.interrupt(), 15000);
			try { if (mutates) await this.nativeMigration?.fence(db); return await operation(new CeStorage(this.connection, db, () => clearTimeout(timer), readDb)); }
			finally { clearTimeout(timer); }
		}, mutates ? "write" : "read", mutates ? teamId : undefined);
	}
	/** Internal only: the directory must come from a controlled spool, not an HTTP path. */
	async stageCeImport(input: CeTargetSpec, directory: string) {
		const spec = validCeTarget(input);
		if (this.importRunning) throw new HttpError(503, 'Another import is running');
		this.importRunning = true;
		let begun = false;
		try {
			const header = await readCePackageHeader(directory);
			await this.withCe(spec.teamId, s => s.begin(spec, header.manifest, header.config, header.checksum)); begun = true;
			for (const file of header.manifest.files) {
				const selected = file.siteId === spec.sourceSiteId;
				let batch: Record<string, unknown>[] = [], offset = 0, bytes = 0;
				const flush = async () => {
					if (!batch.length) return;
					await this.withCe(spec.teamId, s => s.append(spec.siteId, spec.id, file, offset, batch, header));
					offset += batch.length; batch = []; bytes = 0;
				};
				const actual = await inspectCeRows(header.manifest.tables.find(t => t.name === file.table)!, file, fileBytes(resolve(header.directory, file.filename)), undefined, selected ? async row => {
					const size = Buffer.byteLength(canonical(row));
					if (batch.length && (batch.length >= 128 || bytes + size > 1024 ** 2)) await flush();
					batch.push(row); bytes += size;
				} : undefined);
				if (actual.sha256 !== file.sha256 || actual.bytes !== file.bytes) throw new HttpError(422, 'CE partition checksum mismatch');
				await flush();
				if (selected) await this.withCe(spec.teamId, s => s.finish(spec.siteId, spec.id, file, actual));
			}
			return await this.withCe(spec.teamId, s => s.seal(spec.siteId, spec.id));
		} catch (error) {
			if (begun) await this.withCe(spec.teamId, s => s.fail(spec.siteId, spec.id)).catch(() => {});
			throw error;
		} finally { this.importRunning = false; }
	}
	ceConfiguration(teamId: string, siteId: string, id: string) { return this.withCe(teamId, s => s.configuration(siteId, id), false); }
	listCeImports(teamId: string, siteId: string) { return this.withCe(teamId, s => s.list(siteId), false); }
	previewCeImport(teamId: string, siteId: string, id: string) { return this.withCe(teamId, s => s.preview(siteId, id), false); }
	publishCeImport(teamId: string, siteId: string, id: string) { return this.withCe(teamId, async s => { const alias = teamAlias(teamId); try { return await s.publish(siteId, id); } finally { await dropSessionRollup(this.connection, alias); this.invalidateTeamCache(alias); } }); }
	revokeCeImport(teamId: string, siteId: string, id: string) { return this.withCe(teamId, async s => { const alias = teamAlias(teamId); try { return await s.revoke(siteId, id); } finally { await dropSessionRollup(this.connection, alias); this.invalidateTeamCache(alias); } }); }
	private async withImports<T>(teamId: string, operation: (store: ImportStorage) => Promise<T>, mutates = true): Promise<T> {
		if (typeof teamId !== 'string' || !teamId || teamId.length > 200) throw new HttpError(422, 'Invalid import team');
		return this.serial(async () => {
			const db = await this.catalog(teamId), readDb = this.readScope(db);
			const timer = setTimeout(() => this.connection.interrupt(), 15000);
			try { if (mutates) await this.nativeMigration?.fence(db); return await operation(new ImportStorage(this.connection, db, () => clearTimeout(timer), readDb)); }
			finally { clearTimeout(timer); }
		}, mutates ? "write" : "read", mutates ? teamId : undefined);
	}
	/** Internal owner-process API. Paths must come from the trusted import spool, never HTTP input. */
	async stageImport(input: ImportSpec, sources: SourceFile[], options: { umami?: UmamiRange } = {}) {
		const spec = validSpec(input);
		if (this.importRunning) throw new HttpError(503, 'Another import is running');
		this.importRunning = true;
		let begun = false;
		try {
			const manifest = await this.withImports(spec.teamId, s => s.begin(spec)); begun = true;
			const append = async (chunk: Parameters<ImportStorage['append']>[2]) => { await this.withImports(spec.teamId, s => s.append(spec.siteId, spec.id, chunk)); };
			let bundle: { files: Parameters<ImportStorage['finish']>[2][]; details?: Record<string, unknown> };
			if (spec.source === 'umami') {
				// A redelivered job for an import that already passed validation changes nothing.
				if (manifest.state !== 'staging') return { ...manifest, id: spec.id, state: String(manifest.state), summary: JSON.parse(manifest.summary) };
				// Umami events become daily rows only once the whole upload is read, so staging
				// restarts from the beginning; work files stay on this process's own volume.
				await this.withImports(spec.teamId, s => s.resetStaging(spec.siteId, spec.id));
				bundle = await readUmamiBundle(sources, {
					...options.umami, timezone: spec.timezone,
					workDir: resolve(this.dir, 'import-work', createHash('sha256').update(spec.id).digest('hex').slice(0, 32)),
					firstEventAt: (from, to) => this.withImports(spec.teamId, s => s.firstEventAt(spec.siteId, from, to), false),
				}, append);
			}
			// Parsing runs outside the serial gate; ingestion and reports can run between bounded chunks.
			else bundle = await readBundle(sources, append);
			for (const file of bundle.files) await this.withImports(spec.teamId, s => s.finish(spec.siteId, spec.id, file));
			return await this.withImports(spec.teamId, s => s.seal(spec.siteId, spec.id, bundle.files.map(f => f.filename), bundle.details));
		} catch (error) {
			if (begun) await this.withImports(spec.teamId, s => s.fail(spec.siteId, spec.id, error instanceof HttpError ? error.message : 'Import processing failed')).catch(() => {});
			throw error;
		} finally { this.importRunning = false; }
	}
	checkImportCoverage(teamId:string,siteId:string,input:Parameters<ImportStorage['checkCoverage']>[1]) { return this.withImports(teamId,s=>s.checkCoverage(siteId,input), false); }
	previewImport(teamId: string, siteId: string, id: string, options?: Parameters<ImportStorage['preview']>[2]) { return this.withImports(teamId, s => s.preview(siteId,id,options), false); }
	publishImport(teamId: string, siteId: string, id: string, options?: Parameters<ImportStorage['publish']>[2]) { return this.withImports(teamId, async s => { try { return await s.publish(siteId,id,options); } finally { const alias = teamAlias(teamId); this.teamCaches.get(alias)?.coverage.invalidate(); this.siteFacts.get(alias)?.delete(siteId); this.publishedImports.get(alias)?.delete(siteId); } }); }
	revokeImport(teamId: string, siteId: string, id: string) { return this.withImports(teamId, async s => { try { return await s.revoke(siteId,id); } finally { const alias = teamAlias(teamId); this.teamCaches.get(alias)?.coverage.invalidate(); this.siteFacts.get(alias)?.delete(siteId); this.publishedImports.get(alias)?.delete(siteId); } }); }
	listImports(teamId: string, siteId: string) { return this.withImports(teamId, s => s.list(siteId), false); }
	importedReport(teamId: string, siteId: string, input: Parameters<ImportStorage['report']>[1]) { return this.withImports(teamId, s => s.report(siteId,input), false); }
	async ingest(
		batch: IngestBatch,
	): Promise<{ duplicate: boolean; written: number; skipped?: number }> {
		if (
			!batch.id ||
			!batch.teamId ||
			batch.events.length > MAX_SINGLE_BATCH_EVENTS ||
			batch.events.some((e) => e.teamId !== batch.teamId)
		)
			throw new Error("Invalid ingest batch");
		return this.ingestMany([batch]);
	}
	/**
	 * Coalesces one or more contiguous same-team batches into a single DuckDB transaction.
	 * Preserves per-batch idempotency in `ingest_batches`, source_coverage import precedence,
	 * native migration wire compatibility, and post-COMMIT cache publication.
	 */
	async ingestMany(
		batches: IngestBatch[],
	): Promise<{ duplicate: boolean; written: number; skipped?: number; batches?: number }> {
		if (!batches.length) return { duplicate: false, written: 0, batches: 0 };
		const teamId = batches[0]!.teamId;
		let totalEvents = 0;
		const seenBatchIds = new Set<string>();
		const uniqueBatches: IngestBatch[] = [];
		for (let i = 0; i < batches.length; i++) {
			const b = batches[i]!;
			if (!b.id || !b.teamId || b.teamId !== teamId || !Array.isArray(b.events))
				throw new Error("Invalid ingest batch");
			totalEvents += b.events.length;
			if (totalEvents > MAX_COALESCED_BATCH_EVENTS)
				throw new Error("Invalid ingest batch");
			for (let j = 0; j < b.events.length; j++) {
				if (b.events[j]!.teamId !== teamId) throw new Error("Invalid ingest batch");
			}
			if (!seenBatchIds.has(b.id)) {
				seenBatchIds.add(b.id);
				uniqueBatches.push(b);
			}
		}
		return this.serial(async (job) => {
			const db = await this.catalog(teamId);
			const cache = this.getTeamCache(db);
			const cold = this.coldMeta.get(db);
			const touchedRanges = new Map<string, TouchedSiteRange>();
			const coldReceiptOpts = {
				...(cold?.hasColdSessions
					? { sessionsOriginSource: `${db}.tiered.sessions`, maxColdSessionTs: cold.maxColdSessionTs }
					: {}),
				...(cold?.hasColdEvents
					? { eventsOriginSource: `${db}.tiered.events`, maxColdEventTs: cold.maxColdEventTs }
					: {}),
			};
			const receiptOpts = {
				cache,
				...coldReceiptOpts,
			};
			const capturing = Boolean(await this.nativeMigration?.capturing(db));
			let committedAt = 0, written = 0, skipped = 0, committedBatches = 0;
			let dropRollupAfterCommit = false;
			const commitCallbacks: Array<() => void> = [];
			await this.connection.run("BEGIN TRANSACTION");
			try {
				const ids = uniqueBatches.map((b) => b.id);
				const existingRows =
					ids.length === 1
						? await this.rows(`SELECT id FROM ${db}.ingest_batches WHERE id=?`, [ids[0]!])
						: await this.rows(
								`SELECT id FROM ${db}.ingest_batches WHERE id IN (${ids.length <= 64 ? ids.map(() => "?").join(",") : `SELECT unnest(from_json(?, '["VARCHAR"]'))`})`,
								ids.length <= 64 ? ids : [JSON.stringify(ids)],
							);
				const existingIds = new Set(existingRows.map((r) => String(r.id)));
				const freshBatches = uniqueBatches.filter((b) => !existingIds.has(b.id));
				if (!freshBatches.length) {
					await this.connection.run("ROLLBACK");
					job.touchedRanges = touchedRanges;
					return batches.length > 1 ? { duplicate: true, written: 0, batches: 0 } : { duplicate: true, written: 0 };
				}
				committedAt = Date.now();
				committedBatches = freshBatches.length;
				if (capturing && freshBatches.length > 1) {
					// During active native online migration, emit one migration frame per original batch.
					// Bypass hot dedup/session caches within the multi-batch tx so sub-batch k sees
					// uncommitted DuckDB writes from sub-batches 0..k-1, then invalidate RAM caches on COMMIT.
					const migrationReceiptOpts = {
						tablePlans: cache.tablePlans,
						...coldReceiptOpts,
					};
					for (const batch of freshBatches) {
						const mutations: NativeMutation[] = [];
						const kept = await cache.coverage.filterEvents(this.connection, db, batch.events);
						const batchSkipped = batch.events.length - kept.length;
						skipped += batchSkipped;
						const events = [...kept].sort(
							(a, b) => a.receivedAt - b.receivedAt || compareSequence(a.sequence, b.sequence),
						);
						const res = await insertReceiptsWithCache(this.connection, db, events, mutations, migrationReceiptOpts);
						written += res.written;
						await this.connection.run(
							`INSERT INTO ${db}.ingest_batches VALUES (?, ?, ?)`,
							[batch.id, BigInt(committedAt), res.written],
						);
						mutations.push({ kind: "batch", id: batch.id, at: committedAt, written: res.written });
						await this.nativeMigration!.append(db, mutations);
					}
					dropRollupAfterCommit = true;
					commitCallbacks.push(() => this.invalidateTeamCache(db));
				} else {
					const mutations: NativeMutation[] | undefined = capturing ? [] : undefined;
					let allEvents: Receipt[];
					if (freshBatches.length === 1) {
						allEvents = freshBatches[0]!.events;
					} else {
						allEvents = [];
						for (let i = 0; i < freshBatches.length; i++) {
							const evs = freshBatches[i]!.events;
							for (let j = 0; j < evs.length; j++) allEvents.push(evs[j]!);
						}
					}
					const kept = await cache.coverage.filterEvents(this.connection, db, allEvents);
					skipped = allEvents.length - kept.length;
					if (skipped) console.warn(`Skipped ${skipped} native events inside published import coverage`);
					const events = kept.length > 1
						? [...kept].sort((a, b) => a.receivedAt - b.receivedAt || compareSequence(a.sequence, b.sequence))
						: kept;
					const res = await insertReceiptsWithCache(this.connection, db, events, mutations, receiptOpts);
					if (res.touchedSiteRanges) {
						for (const [siteId, r] of res.touchedSiteRanges) {
							const existing = touchedRanges.get(siteId);
							if (!existing) {
								touchedRanges.set(siteId, { minTs: r.minTs, maxTs: r.maxTs });
							} else {
								if (r.minTs < existing.minTs) existing.minTs = r.minTs;
								if (r.maxTs > existing.maxTs) existing.maxTs = r.maxTs;
							}
						}
					} else {
						for (let i = 0; i < res.committedFacts.length; i++) {
							const fact = res.committedFacts[i]!;
							const existing = touchedRanges.get(fact.siteId);
							if (!existing) {
								touchedRanges.set(fact.siteId, { minTs: fact.receivedAt, maxTs: fact.receivedAt });
							} else {
								if (fact.receivedAt < existing.minTs) existing.minTs = fact.receivedAt;
								if (fact.receivedAt > existing.maxTs) existing.maxTs = fact.receivedAt;
							}
						}
					}
					commitCallbacks.push(res.commitCache);
					commitCallbacks.push(() => this.applyIngestedSiteFacts(db, res.committedFacts));
					const rollupState = this.rollupStates.get(db);
					if (rollupState && res.rollupDelta) {
						if (rollupState.ready) {
							const rollupEventsSrc =
								cold?.hasColdEvents && res.rollupDelta.minSessionTs - SESSION_WINDOW_MS <= cold.maxColdEventTs
									? `${db}.tiered.events`
									: `${db}.main.events`;
							const nextRollup = await syncSessionRollupInTx(
								this.connection,
								db,
								rollupState,
								res.rollupDelta,
								rollupEventsSrc,
							);
							commitCallbacks.push(() => this.rollupStates.set(db, nextRollup));
						} else {
							const nextCount = rollupState.sessionCount + res.rollupDelta.newSessionsDelta;
							const nextMaxLast = Math.max(rollupState.maxLastAt, res.rollupDelta.maxBatchLastAt);
							const nextEventCount = rollupState.eventCount + res.rollupDelta.insertedEventsCount;
							const nextMaxReceivedAt = Math.max(rollupState.maxReceivedAt, res.rollupDelta.maxEventTs);
							commitCallbacks.push(() => {
								if (nextCount >= MIN_SESSIONS_FOR_ROLLUP) this.rollupStates.delete(db);
								else {
									rollupState.sessionCount = nextCount;
									rollupState.maxLastAt = nextMaxLast;
									rollupState.eventCount = nextEventCount;
									rollupState.maxReceivedAt = nextMaxReceivedAt;
								}
							});
						}
					}
					written = res.written;
					if (freshBatches.length === 1) {
						await this.connection.run(
							`INSERT INTO ${db}.ingest_batches VALUES (?, ?, ?)`,
							[freshBatches[0]!.id, BigInt(committedAt), written],
						);
						if (mutations) {
							mutations.push({ kind: "batch", id: freshBatches[0]!.id, at: committedAt, written });
							await this.nativeMigration!.append(db, mutations);
						}
					} else {
						const placeholders = freshBatches.map(() => "(?, ?, ?)").join(",");
						const batchArgs: DuckDBValue[] = [];
						for (let i = 0; i < freshBatches.length; i++) {
							const b = freshBatches[i]!;
							batchArgs.push(b.id, BigInt(committedAt), b.events.length);
						}
						await this.connection.run(
							`INSERT INTO ${db}.ingest_batches VALUES ${placeholders}`,
							batchArgs,
						);
					}
				}
				await this.connection.run("COMMIT");
				// Publish receipts and sessions to hot in-memory caches ONLY after durable COMMIT.
				for (const publish of commitCallbacks) publish();
			} catch (error) {
				await this.connection.run("ROLLBACK").catch(() => {});
				throw error;
			}
			if (dropRollupAfterCommit) {
				await dropSessionRollup(this.connection, db);
				this.rollupStates.delete(db);
			} else {
				job.touchedRanges = touchedRanges;
			}
			// Best-effort post-commit retention check: never fail an already-committed batch.
			const lastCheck = this.batchPruneCheckedAt.get(db) ?? 0;
			if (committedAt - lastCheck >= INGEST_BATCH_PRUNE_INTERVAL_MS) {
				this.batchPruneCheckedAt.set(db, committedAt);
				const expired = await hasExpiredIngestBatches(this.connection, db, committedAt - INGEST_BATCH_RETENTION_MS).catch(() => false);
				if (expired) {
					this.queueIngestBatchPrune(db, teamId);
				}
			}
			if (this.coldArchiveDays) {
				const lastArch = this.lastColdArchiveAt.get(db) ?? 0;
				if (committedAt - lastArch >= COLD_ARCHIVE_CHECK_INTERVAL_MS) {
					this.lastColdArchiveAt.set(db, committedAt);
					this.queueColdArchive(db, teamId, this.coldArchiveDays);
				}
			}
			return {
				duplicate: false,
				written,
				...(skipped ? { skipped } : {}),
				...(batches.length > 1 ? { batches: committedBatches } : {}),
			};
		}, "write", teamId);
	}
  async ingestBots(batch: QueueBatch<BotReceipt>) {
    if (this.pending) throw new HttpError(503, 'Interactive analytics has priority');
    return this.serial(async () => {
      const db = await this.catalog(batch.teamId), capture = await this.nativeMigration?.capturing(db);
      return insertBots(this.connection, db, batch, capture ? mutation => this.nativeMigration!.append(db,[mutation]) : undefined);
    }, "background", batch.teamId);
  }
  async bots(q: ReportRequest, search = '', offset = 0, limit = 25, category?: BotCategory) {
    return this.readConcurrent(q.teamId, async (conn, db) => {
      const timer = setTimeout(() => conn.interrupt(), 15000);
      try { return await botReport(conn, db, q, search, offset, limit, category); }
      finally { clearTimeout(timer); }
    });
  }
  async crawls(q: ReportRequest) {
    return this.readConcurrent(q.teamId, async (conn, db) => {
      const timer = setTimeout(() => conn.interrupt(), 15000);
      try { return await crawlReport(conn, db, q); }
      finally { clearTimeout(timer); }
    });
  }
  async statsQuery(scope: {teamId:string;siteId:string;timezone:string;reportingCurrency?:string;exchangeRates?:Record<string,number>},input:unknown,definitions:GoalDefinition[]=[],now=Date.now()) {
    const query=validStatsQuery(input),range=statsRange(query.date_range,scope.timezone,now),goals=validGoalDefinitions(definitions);
    return this.readConcurrent(scope.teamId, async (conn, db) => {
      const isAll=query.date_range==='all';
      const fullReadDb=this.readScope(db);
      const readDb=isAll ? fullReadDb : this.readScope(db, range.start);
      const coldMeta=this.coldMeta.get(db);
      const tableSources=buildPrunedTableSources(db, coldMeta, isAll ? undefined : range.start, isAll ? undefined : range.end, scope.siteId);
      const sessionTableSources=buildPrunedTableSources(db, coldMeta, undefined, undefined, scope.siteId);
      const timer=setTimeout(()=>conn.interrupt(),15000);
      try{
        const publishedFiles=query.include.imports ? await this.getPublishedImportFiles(db, scope.siteId, conn) : [];
        return await new StatsQueryEngine(conn,readDb,{...scope,...range},query,goals,{tableSources,sessionTableSources,fullReadDb,hasPublishedImports:publishedFiles.length>0,getPublishedFiles:async()=>publishedFiles}).run();
      }
      finally{clearTimeout(timer);}
    });
  }
  async statsV1(scope:{teamId:string;siteId:string;timezone:string},endpoint:StatsV1Endpoint,input:unknown,definitions:GoalDefinition[]=[],now=Date.now()) {
    const plan=statsV1Plan(endpoint,input,scope.timezone,now),goals=validGoalDefinitions(definitions);
    for(const filter of plan.query.filters)if(filter[1]==='event:goal'){
      const values=filter[2] as string[];
      if(values.some(name=>!goals.some(g=>g.name===name)))throw new HttpError(400,'A goal in the filter is not configured for this site');
    }
    return this.readConcurrent(scope.teamId, async (conn, db) => {
      const timer=setTimeout(()=>conn.interrupt(),15000);
      try {
        const fullReadDb=this.readScope(db);
        const coldMeta=this.coldMeta.get(db);
        const sessionTableSources=buildPrunedTableSources(db, coldMeta, undefined, undefined, scope.siteId);
        const publishedFiles=(plan.query.include.imports || plan.comparison?.include.imports) ? await this.getPublishedImportFiles(db, scope.siteId, conn) : [];
        const run=(query:StatsQuery)=>{
          const r=statsRange(query.date_range,scope.timezone,now);
          const isAll=query.date_range==='all';
          const readDb=isAll ? fullReadDb : this.readScope(db, r.start);
          const tableSources=buildPrunedTableSources(db, coldMeta, isAll ? undefined : r.start, isAll ? undefined : r.end, scope.siteId);
          return new StatsQueryEngine(conn,readDb,{...scope,...r},query,goals,{legacy:true,tableSources,sessionTableSources,fullReadDb,hasPublishedImports:publishedFiles.length>0,getPublishedFiles:async()=>publishedFiles}).run();
        };
        const result=await run(plan.query),comparison=plan.comparison?await run(plan.comparison):undefined;
        return formatStatsV1(plan,result,comparison);
      }finally{clearTimeout(timer);}
    });
  }

  async overviewCard(q: ReportRequest): Promise<OverviewCard> {
    return this.serial(async () => {
      const db = await this.catalog(q.teamId), readDb = this.readScope(db, q.start);
      const timer = setTimeout(() => this.connection.interrupt(), 15000);
      try {
        await this.ensureRollupFor(db, q.teamId);
        return await this.reports(db, q, readDb, this.connection, true).overviewCard();
      }
      finally { clearTimeout(timer); }
    }, "priority");
  }

  async overviewTotals(q: ReportRequest): Promise<OverviewMetrics> {
    return this.serial(async () => {
      const db = await this.catalog(q.teamId), readDb = this.readScope(db, q.start);
      const timer = setTimeout(() => this.connection.interrupt(), 15000);
      try {
        await this.ensureRollupFor(db, q.teamId);
        return await this.reports(db, q, readDb).overviewTotals();
      }
      finally { clearTimeout(timer); }
    }, "priority");
  }

  async currentVisitors(q: ReportRequest): Promise<{ currentVisitors: number }> {
    return this.serial(async () => {
      const db = await this.catalog(q.teamId), start = q.end - 300000, readDb = this.readScope(db, start);
      const tableSources = buildPrunedTableSources(db, this.coldMeta.get(db), start, q.end, q.siteId);
      const { from, values } = reportScope({ ...q, start, includeImported: false }, readDb, false, false, false, false, false, false, tableSources);
      const timer = setTimeout(() => this.connection.interrupt(), 15000);
      try {
        const counts = await this.rows(`SELECT count(DISTINCT e.visitor_id) AS visitors ${from} AND e.session_id!=''`, values);
        return { currentVisitors: Number(counts[0]!.visitors) };
      } finally { clearTimeout(timer); }
    }, "light");
  }

	async overview(q: ReportRequest): Promise<Overview> {
    return this.readConcurrent(q.teamId, async (conn, db) => {
      const readDb = this.readScope(db, q.start);
      const timer = setTimeout(() => conn.interrupt(), 15000);
      try { return await this.reports(db, q, readDb, conn).overview(); }
      finally { clearTimeout(timer); }
    });
  }

	async breakdown(
		q: ReportRequest,
		dimension: ReportDimension,
		limit = 9,
		search = "",
    offset = 0,
    order: { sort?: unknown; direction?: unknown } = {},
	): Promise<DimensionReport> {
		if (
			!Number.isInteger(limit) ||
			limit < 1 ||
			limit > (dimension === "country" ? 250 : 100)
		)
			throw new HttpError(400, "Invalid report limit");
		if (typeof search !== "string" || search.length > 2000)
			throw new HttpError(400, "Invalid search");
    if(!Number.isSafeInteger(offset)||offset<0||offset>100000)throw new HttpError(400,"Invalid report offset");
    field(dimension); // Validate even if the native query has no rows.
    const ordering = validBreakdownOrder(dimension, order);
    const alias = teamAlias(q.teamId);
    const scopeKey = this.reportScopeKey(alias, q);
    return this.readConcurrent(q.teamId, async (conn, db) => {
      // If overviewCard already folded this breakdown into its single-pass scan within the same
      // committed team write generation, return the exact precomputed report with 0 SQL.
      const currentKey = this.breakdownScopedKey(db, scopeKey, dimension, limit, search, offset, ordering);
      const coalesced = this.coalescedBreakdowns.get(currentKey);
      if (coalesced) {
        this.coalescedBreakdowns.delete(currentKey);
        this.coalescedBreakdowns.set(currentKey, coalesced);
        this.totalHits++;
        return structuredClone(coalesced.report);
      }
      const readDb = this.readScope(db, q.start);
      const timer = setTimeout(() => conn.interrupt(), 15000);
      try { return await this.reports(db, q, readDb, conn).breakdown(dimension, limit, search, offset, ordering); }
      finally { clearTimeout(timer); }
    }, { scopeKey, dimension, limit, search, offset, order: ordering });
  }

  async details(q: ReportRequest, options: { kind: string; search?: string; offset?: number; limit?: number; sort?: string; direction?: string }): Promise<import('@evumi/shared').DetailReport> {
    const { kind, search = '', offset = 0, limit = 25, direction = 'desc' } = options;
    if (!['pages','events','sessions','realtime'].includes(kind) || !Number.isInteger(limit) || limit < 1 || limit > 100 || !Number.isInteger(offset) || offset < 0 || offset > 100000 || typeof search !== 'string' || search.length > 500 || !['asc','desc'].includes(direction)) throw new HttpError(400, 'Invalid detail query');
    const allowedSort = kind === 'sessions' || kind === 'realtime' ? ['startedAt','duration','events','pageviews'] : ['name','visitors','visits','events','pageviews','bounceRate','duration'];
    const sort = options.sort || (kind === 'sessions' || kind === 'realtime' ? 'startedAt' : kind === 'pages' ? 'pageviews' : 'events');
    if (!allowedSort.includes(sort)) throw new HttpError(400, 'Invalid detail sort');
    return this.serial(async () => {
      const baseDb = await this.catalog(q.teamId);
      const coldMeta = this.coldMeta.get(baseDb);
      const fullDb = this.readScope(baseDb);
      const db = kind === 'sessions' ? fullDb : this.readScope(baseDb, q.start);
      const tableSources = buildPrunedTableSources(baseDb, coldMeta, q.start, q.end, q.siteId);
      // For kind==='sessions', `selected` and `ev_meta` must span cross-UTC-midnight cold partitions
      // for long-running sessions, while still pruning unrelated sites' Parquet files.
      const fullSiteSources = kind === 'sessions'
        ? buildPrunedTableSources(baseDb, coldMeta, undefined, undefined, q.siteId)
        : undefined;
      const scopeSources = kind === 'sessions'
        ? (tableSources || fullSiteSources
            ? {
                events: tableSources?.events ?? `${this.readScope(baseDb, q.start)}.events`,
                sessions: fullSiteSources?.sessions ?? `${fullDb}.sessions`,
              }
            : undefined)
        : tableSources;
      const eventsSource = fullSiteSources?.events ?? `${fullDb}.events`;
      const sessionsSource = fullSiteSources?.sessions ?? `${fullDb}.sessions`;
      const { from, values } = reportScope(q, db, false, false, kind === 'pages' || kind === 'events', false, false, false, scopeSources);
      const timer = setTimeout(() => this.connection.interrupt(), 15000);
      try {
        let rows: Row[];
        if (kind === 'sessions') {
          const searchClause = search ? ' AND (contains(lower(s.id),lower(?)) OR contains(lower(s.entry_page),lower(?)))' : '';
          // Paginate matching sessions FIRST (LIMIT 25) before joining events for geo/device enrichment.
          rows = await this.rows(`WITH eligible AS (SELECT DISTINCT e.session_id ${from} AND e.session_id!=''), selected AS (
            SELECT s.id,s.id AS name,s.started_at,s.last_at,s.started_at "startedAt",s.entry_page "entryPage",s.exit_page "exitPage",s.source,
            s.pageviews,s.events,1 visitors,1 visits,CASE WHEN s.is_bounce THEN 100 ELSE 0 END "bounceRate",(s.last_behavior_at-s.started_at)/1000.0 duration
            FROM ${sessionsSource} s JOIN eligible x ON x.session_id=s.id
            WHERE s.site_id=? AND s.last_at>=? AND s.started_at<?${searchClause}
          ), paged AS MATERIALIZED (
            SELECT *,count(*) OVER() total FROM selected ORDER BY "${sort}" ${direction},id LIMIT ? OFFSET ?
          ), ev_meta AS (
            SELECT e.session_id,
              arg_min(e.country,e.sequence) country,arg_min(e.city,e.sequence) city,arg_min(e.browser,e.sequence) browser,arg_min(e.os,e.sequence) os,arg_min(e.device,e.sequence) device
            FROM ${eventsSource} e JOIN paged p ON p.id=e.session_id
            WHERE e.site_id=? AND e.received_at>=(SELECT min(started_at) FROM paged) AND e.received_at<=(SELECT max(last_at) FROM paged)
              AND e.received_at>=p.started_at AND e.received_at<=p.last_at AND ${excludeNonTrafficSQL('e')}
            GROUP BY e.session_id
          )
          SELECT p.id,p.name,p."startedAt",p."entryPage",p."exitPage",p.source,p.pageviews,p.events,p.visitors,p.visits,p."bounceRate",p.duration,
            m.country,m.city,m.browser,m.os,m.device,p.total
          FROM paged p LEFT JOIN ev_meta m ON m.session_id=p.id
          ORDER BY p."${sort}" ${direction},p.id`, [...values,q.siteId,BigInt(q.start - SESSION_WINDOW_MS),BigInt(q.end + SESSION_WINDOW_MS),...(search ? [search, search] : []),limit+1,offset,q.siteId]);
        } else if (kind === 'realtime') {
          const searchClause = search ? ' AND (contains(lower(e.name),lower(?)) OR contains(lower(e.pathname),lower(?)))' : '';
          rows = await this.rows(`SELECT e.id,CASE WHEN e.name='pageview' THEN e.pathname ELSE e.name END AS name,e.received_at "startedAt",e.pathname "entryPage",e.source,e.country,e.city,e.latitude,e.longitude,e.browser,e.os,e.device,1 visitors,1 visits,CASE WHEN e.name='pageview' THEN 1 ELSE 0 END pageviews,1 events,NULL "bounceRate",NULL duration,count(*) OVER() total ${from}${searchClause} ORDER BY e.received_at DESC,e.sequence DESC LIMIT ? OFFSET ?`, [...values,...(search ? [search, search] : []),limit+1,offset]);
        } else {
          const column = kind === 'pages' ? 'e.pathname' : 'e.name';
          const condition = kind === 'pages' ? "e.name='pageview'" : "e.name!='pageview'";
          const bounce=bounceEligibility(q,kind==='pages'?'page':undefined);
          const searchClause = search ? ` AND contains(lower(${column}),lower(?))` : '';
          rows = await this.rows(`WITH filtered AS MATERIALIZED (SELECT ${column} AS name,e.visitor_id,e.session_id,e.name event_name,s.is_bounce,${bounce.sql} bounce_eligible,(s.last_behavior_at-s.started_at)/1000.0 duration ${from} AND ${condition}${searchClause}),
          counts AS (SELECT name,${kind==='pages'?"count(DISTINCT visitor_id) FILTER(WHERE session_id!='')":'count(DISTINCT visitor_id)'} visitors,count(DISTINCT session_id) FILTER(WHERE session_id!='') visits,count(*) events,count(*) FILTER(WHERE event_name='pageview') pageviews FROM filtered GROUP BY name),
          sessions AS (SELECT name,avg(CASE WHEN is_bounce THEN 100 ELSE 0 END) FILTER(WHERE session_id!='' AND bounce_eligible) "bounceRate",avg(duration) FILTER(WHERE session_id!='') duration FROM (SELECT DISTINCT name,session_id,is_bounce,duration,bounce_eligible FROM filtered) GROUP BY name)
          SELECT c.name AS id,c.*,coalesce(s."bounceRate",0) "bounceRate",s.duration,count(*) OVER() total FROM counts c JOIN sessions s USING(name) ORDER BY "${sort}" ${direction},c.name LIMIT ? OFFSET ?`, [...bounce.values,...values,...(search ? [search] : []),limit+1,offset]);
          // One bounded aggregate for the displayed rows, not one query per sparkline.
          if (rows.length) {
            const pageNames = rows.slice(0, limit).map(r => r.name);
            const bucketMs = Math.max(1, Math.ceil((q.end - q.start) / 28));
            const trendScope = reportScope(q, db, false, false, false, false, false, false, tableSources);
            const trends = await this.rows(`SELECT ${column} AS name,floor((e.received_at-?)/?)::INTEGER AS date,count(*) AS value ${trendScope.from} AND ${condition} AND ${column} IN (${pageNames.map(()=>'?').join(',')}) GROUP BY 1,2`, [q.start,bucketMs,...trendScope.values,...pageNames]);
            const byName = new Map<string, Map<number, number>>();
            for (const t of trends) {
              const name = String(t.name);
              let inner = byName.get(name);
              if (!inner) { inner = new Map(); byName.set(name, inner); }
              inner.set(Number(t.date), Number(t.value));
            }
            for (const row of rows) {
              const inner = byName.get(String(row.name));
              row.trend = Array.from({length:28},(_,index)=>({date:String(q.start+index*bucketMs),value:inner?.get(index)||0}));
            }
          }
        }
        return { hasMore: rows.length > limit, total: Number(rows[0]?.total || 0), rows: rows.slice(0,limit).map(({total,...r})=>({...r,visitors:Number(r.visitors),visits:Number(r.visits),pageviews:Number(r.pageviews),events:Number(r.events),startedAt:r.startedAt == null ? undefined : Number(r.startedAt),duration:r.duration == null ? null : Number(r.duration),bounceRate:r.bounceRate == null ? null : Number(r.bounceRate)})) as import('@evumi/shared').DetailRow[] };
      } finally { clearTimeout(timer); }
    }, "read");
  }
  async sessionTimeline(q: ReportRequest, sessionId: unknown): Promise<import('@evumi/shared').TimelineEvent[]> {
    if (typeof sessionId !== 'string' || !sessionId.trim() || sessionId.length > 200) throw new HttpError(400,'Invalid session');
    const id = sessionId.trim();
    return this.serial(async()=>{
      const baseDb=await this.catalog(q.teamId), coldMeta=this.coldMeta.get(baseDb), fullDb=this.readScope(baseDb);
      const windowSources = buildPrunedTableSources(baseDb, coldMeta, q.start, q.end, q.siteId);
      const fullSiteSources = buildPrunedTableSources(baseDb, coldMeta, undefined, undefined, q.siteId);
      const authSources = windowSources || fullSiteSources
        ? {
            events: windowSources?.events ?? `${this.readScope(baseDb, q.start)}.events`,
            sessions: fullSiteSources?.sessions ?? `${fullDb}.sessions`,
          }
        : undefined;
      const {from,values}=reportScope(q,fullDb,false,false,true,true,true,false,authSources);
      const timer=setTimeout(()=>this.connection.interrupt(),15000);
      try {
        // Authorize the selected session against the same site, range and filters (including
        // attached diagnostic events across range boundaries) and capture its [started_at, last_at] bounds.
        const eligible=await this.rows(`SELECT e.id,s.started_at,s.last_at ${from} AND e.session_id=? LIMIT 1`,[...values,id]);
        if(!eligible.length)throw new HttpError(404,'Session not found in this report');
        const startedAt = eligible[0]!.started_at == null ? undefined : Number(eligible[0]!.started_at);
        const lastAt = eligible[0]!.last_at == null ? undefined : Number(eligible[0]!.last_at);
        const hasBounds = startedAt !== undefined && lastAt !== undefined && Number.isFinite(startedAt) && Number.isFinite(lastAt);
        const minTs = hasBounds ? startedAt - SESSION_WINDOW_MS : undefined;
        const maxTs = hasBounds ? lastAt + SESSION_WINDOW_MS : undefined;
        const evDb = hasBounds ? this.readScope(baseDb, minTs) : this.readScope(baseDb);
        const evSources = buildPrunedTableSources(baseDb, this.coldMeta.get(baseDb), minTs, maxTs, q.siteId);
        const eventsSource = evSources?.events ?? `${evDb}.events`;
        const rows = hasBounds
          ? await this.rows(`SELECT id,name,pathname,received_at AS time,props FROM ${eventsSource} WHERE site_id=? AND received_at>=? AND received_at<=? AND session_id=? AND ${excludeNonTrafficSQL()} ORDER BY received_at,sequence LIMIT 501`,[q.siteId,BigInt(minTs!),BigInt(maxTs!),id])
          : await this.rows(`SELECT id,name,pathname,received_at AS time,props FROM ${eventsSource} WHERE site_id=? AND session_id=? AND ${excludeNonTrafficSQL()} ORDER BY received_at,sequence LIMIT 501`,[q.siteId,id]);
        if(JSON.stringify(rows).length>2_000_000)throw new HttpError(422,'Session data exceeds the response limit');
        if(rows.length>500)throw new HttpError(422,'Session contains more than 500 events; narrow the report');
        return rows.map(r=>({...r,time:Number(r.time),props:typeof r.props==='string'?JSON.parse(r.props):r.props})) as import('@evumi/shared').TimelineEvent[];
      }finally{clearTimeout(timer);}
    }, "read");
  }
	async goals(
		q: ReportRequest,
		definitions: GoalDefinition[],
	): Promise<GoalReport[]> {
    definitions = validGoalDefinitions(definitions);
    if (!definitions.length && !q.filters?.some((f) => f.dimension === "goal")) return [];
    return this.readConcurrent(q.teamId, async (conn, db) => {
      const readDb = this.readScope(db, q.start);
      const timer = setTimeout(() => conn.interrupt(), 15000);
      try { return await this.reports(db, q, readDb, conn).goals(definitions); }
      finally { clearTimeout(timer); }
    });
  }

	async properties(q: ReportRequest): Promise<string[]> {
		return this.readConcurrent(q.teamId, async (conn, db) => {
			const readDb = this.readScope(db, q.start),
				tableSources = buildPrunedTableSources(db, this.coldMeta.get(db), q.start, q.end, q.siteId),
				{ from, values } = reportScope(q, readDb, false, false, false, false, false, false, tableSources);
			const timer = setTimeout(() => conn.interrupt(), 15000);
			try {
				const native = (
					await this.rowsOn(
						conn,
						`SELECT DISTINCT unnest(json_keys(e.props)) AS name ${from} ORDER BY name LIMIT 100`,
						values,
					)
				).map((r) => r.name);
        const imported = await this.reports(db,q,readDb,conn).propertyKeys();
        return [...new Set([...native,...imported])].sort().slice(0,100);
			} finally {
				clearTimeout(timer);
			}
		});
	}
	private async fetchJourneys(
		q: ReportRequest,
		direction: "forward" | "backward" = "forward",
		includeEngagement = false,
		crossSession = false,
		windowMinutes = 0,
		conn: DuckDBConnection = this.connection,
		attachedDb?: string,
		funnelPushdown?: { step0: FunnelStep; needProps: boolean },
		needProps = true,
	): Promise<{ rows: DuckDBValue[][]; precomputed?: { coverage: FunnelResult["coverage"]; watermark: number | null } }> {
		const baseDb = attachedDb ?? await this.catalog(q.teamId),
			fullHistory = direction === "backward" || crossSession,
			db = fullHistory ? this.readScope(baseDb) : this.readScope(baseDb, q.start),
			now = Date.now(),
			upper = Math.max(q.end, now),
			followUpEnd = crossSession
				? (windowMinutes > 0 ? Math.min(upper, q.end + windowMinutes * 60_000) : upper)
				: q.end,
			eventEnd = crossSession ? followUpEnd : Math.max(q.end + SESSION_WINDOW_MS, now),
			tableSources = buildPrunedTableSources(baseDb, this.coldMeta.get(baseDb), fullHistory ? undefined : q.start, fullHistory ? undefined : eventEnd, q.siteId),
			eventsSource = tableSources?.events ?? `${db}.events`,
			sessionsSource = tableSources?.sessions ?? `${db}.sessions`,
			{ from, values } = reportScope(q, db, includeEngagement, false, false, false, false, false, tableSources);
		const sessionFilter = crossSession
			? "(s.visitor_id IN (SELECT DISTINCT visitor_id FROM eligible) OR s.latest_visitor_id IN (SELECT DISTINCT visitor_id FROM eligible) OR s.id IN (SELECT DISTINCT session_id FROM eligible))"
			: "s.id IN (SELECT DISTINCT session_id FROM eligible)";
		const eventKindFilter = includeEngagement ? excludeDiagnosticSQL("e") : excludeNonTrafficSQL("e");
		const selectedVisitorsCTE = crossSession
			? ", selected_visitors AS (SELECT DISTINCT visitor_id FROM eligible UNION SELECT DISTINCT visitor_id FROM selected_sessions UNION SELECT DISTINCT latest_visitor_id FROM selected_sessions)"
			: "";
		const sessionlessUnion = crossSession
			? ` UNION ALL SELECT e.id,e.session_id,e.visitor_id,e.received_at,e.sequence,e.name,e.pathname,e.props,e.received_at AS last_at,e.order_quality,e.scroll_depth,e.revenue_amount,e.revenue_currency,e.revenue_reporting_amount,e.revenue_reporting_currency,EXISTS(SELECT 1 FROM eligible c WHERE c.id=e.id) eligible FROM ${eventsSource} e WHERE e.site_id=? AND e.session_id='' AND ${eventKindFilter} AND e.received_at<? ${direction === "forward" ? "AND e.received_at>=?" : ""} AND e.visitor_id IN (SELECT visitor_id FROM selected_visitors)`
			: "";
		const cte = `WITH eligible AS MATERIALIZED (SELECT e.id,e.session_id,e.visitor_id ${from}), selected_sessions AS MATERIALIZED (SELECT s.id,s.visitor_id,s.latest_visitor_id,s.started_at,s.last_at FROM ${sessionsSource} s WHERE s.site_id=? AND s.last_at>=? AND s.started_at<? AND ${sessionFilter})${selectedVisitorsCTE}, selected AS MATERIALIZED (SELECT e.id,e.session_id,e.visitor_id,e.received_at,e.sequence,e.name,e.pathname,e.props,s.last_at,e.order_quality,e.scroll_depth,e.revenue_amount,e.revenue_currency,e.revenue_reporting_amount,e.revenue_reporting_currency,EXISTS(SELECT 1 FROM eligible c WHERE c.id=e.id) eligible FROM ${eventsSource} e JOIN selected_sessions s ON s.id=e.session_id WHERE e.site_id=? AND ${eventKindFilter} AND e.received_at>=(SELECT min(started_at) FROM selected_sessions)-${SESSION_WINDOW_MS} AND e.received_at<=(SELECT max(last_at) FROM selected_sessions)+${SESSION_WINDOW_MS} AND e.received_at<? ${direction === "forward" ? "AND e.received_at>=?" : ""}${sessionlessUnion}), budget AS (SELECT count(*) _n,coalesce(sum(length(CAST(props AS VARCHAR))),0) _bytes FROM selected)`;
		const params: DuckDBValue[] = [
			...values,
			q.siteId,
			BigInt(q.start - SESSION_WINDOW_MS),
			BigInt(followUpEnd + SESSION_WINDOW_MS),
			q.siteId,
			BigInt(eventEnd),
			...(direction === "forward" ? [BigInt(q.start)] : []),
			...(crossSession ? [q.siteId, BigInt(eventEnd), ...(direction === "forward" ? [BigInt(q.start)] : [])] : []),
		];
		const propsCol = needProps ? "CAST(s.props AS VARCHAR)" : "'{}'";
		if (funnelPushdown) {
			const step0 = funnelPushdown.step0;
			const step0Sql =
				step0.kind === "event"
					? "name=?"
					: step0.match === "prefix"
						? "name='pageview' AND starts_with(pathname,?)"
						: "name='pageview' AND pathname=?";
			const reader = await conn.runAndReadAll(
				`${cte},
				ambig AS MATERIALIZED (
					SELECT session_id FROM selected WHERE session_id!=''
					GROUP BY session_id, received_at
					HAVING count(*)>1 AND bool_or(order_quality IS NOT NULL AND order_quality NOT IN ('received','reliable'))
				),
				ambig_set AS MATERIALIZED (SELECT DISTINCT session_id FROM ambig),
				cov AS MATERIALIZED (
					SELECT
						count(DISTINCT session_id) FILTER(WHERE session_id!='')::BIGINT _tot_ses,
						count(DISTINCT session_id) FILTER(WHERE session_id!='' AND order_quality='timestamp-only')::BIGINT _ts_only,
						(SELECT count(*)::BIGINT FROM ambig_set) _ambig_ses,
						max(received_at) FILTER(WHERE session_id NOT IN (SELECT session_id FROM ambig_set))::BIGINT _watermark
					FROM selected
				),
				entering AS MATERIALIZED (
					SELECT DISTINCT session_id FROM selected
					WHERE eligible AND received_at>=? AND received_at<?
						AND session_id!=''
						AND session_id NOT IN (SELECT session_id FROM ambig_set)
						AND ${step0Sql}
				)
				SELECT s.id,s.session_id,s.visitor_id,s.received_at,s.sequence,s.name,s.pathname,${funnelPushdown.needProps ? "CAST(s.props AS VARCHAR)" : "'{}'"},s.eligible,s.last_at,s.order_quality,s.scroll_depth,s.revenue_amount::VARCHAR,s.revenue_currency,s.revenue_reporting_amount::VARCHAR,s.revenue_reporting_currency,b._n,b._bytes,c._tot_ses,c._ts_only,c._ambig_ses,c._watermark
				FROM budget b CROSS JOIN cov c
				LEFT JOIN selected s ON b._n<=100000 AND b._bytes<=8388608 AND s.session_id IN (SELECT session_id FROM entering)
				ORDER BY s.session_id,s.received_at,s.sequence,s.id`,
				[...params, BigInt(q.start), BigInt(q.end), step0.value],
			);
			const rows = reader.getRows();
			if (!rows.length) {
				return {
					rows: [],
					precomputed: {
						coverage: { totalSessions: 0, analyzedSessions: 0, excludedAmbiguousSessions: 0, timestampOnlySessions: 0 },
						watermark: null,
					},
				};
			}
			const first = rows[0]!;
			if (Number(first[16]) > 100000 || Number(first[17]) > 8 * 1024 * 1024) {
				throw new HttpError(422, "Too many events for this query; narrow the date range");
			}
			const totalSessions = Number(first[18] ?? 0);
			const timestampOnlySessions = Number(first[19] ?? 0);
			const excludedAmbiguousSessions = Number(first[20] ?? 0);
			const watermark = first[21] == null ? null : Number(first[21]);
			const precomputed = {
				coverage: {
					totalSessions,
					analyzedSessions: totalSessions - excludedAmbiguousSessions,
					excludedAmbiguousSessions,
					timestampOnlySessions,
				},
				watermark,
			};
			if (first[0] == null) return { rows: [], precomputed };
			return { rows, precomputed };
		}
		// Single-pass budget enforcement + fetch: if budget exceeds 100k rows or 8 MiB props,
		// the LEFT JOIN returns 1 sentinel row without sorting or transferring any event rows.
		const reader = await conn.runAndReadAll(
			`${cte} SELECT s.id,s.session_id,s.visitor_id,s.received_at,s.sequence,s.name,s.pathname,${propsCol},s.eligible,s.last_at,s.order_quality,s.scroll_depth,s.revenue_amount::VARCHAR,s.revenue_currency,s.revenue_reporting_amount::VARCHAR,s.revenue_reporting_currency,b._n,b._bytes FROM budget b LEFT JOIN selected s ON b._n<=100000 AND b._bytes<=8388608 ORDER BY s.session_id,s.received_at,s.sequence,s.id`,
			params,
		);
		const rows = reader.getRows();
		if (!rows.length) return { rows: [] };
		const first = rows[0]!;
		if (Number(first[16]) > 100000 || Number(first[17]) > 8 * 1024 * 1024) {
			throw new HttpError(
				422,
				"Too many events for this query; narrow the date range",
			);
		}
		if (first[0] == null) return { rows: [] };
		return { rows };
	}
	private mapJourneys(rows: DuckDBValue[][]): JourneyEvent[] {
		const out = new Array<JourneyEvent>(rows.length);
		for (let i = 0; i < rows.length; i++) {
			const e = rows[i]!;
			const rawProps = e[7];
			const props =
				rawProps == null || rawProps === "{}"
					? EMPTY_PROPS
					: typeof rawProps === "string"
						? JSON.parse(rawProps)
						: (rawProps as unknown as Record<string, string>);
			out[i] = {
				id: String(e[0]),
				session: String(e[1]),
				visitor: String(e[2]),
				time: Number(e[3]),
				sequence: String(e[4]),
				name: String(e[5]),
				page: String(e[6]),
				props,
				eligible: Boolean(e[8]),
				lastAt: Number(e[9]),
				orderQuality: e[10] == null ? undefined : String(e[10]),
				scrollDepth: e[11] == null ? null : Number(e[11]),
				revenueAmount: e[12] == null ? null : String(e[12]),
				revenueCurrency: e[13] == null ? null : String(e[13]),
				revenueReportingAmount: e[14] == null ? null : String(e[14]),
				revenueReportingCurrency: e[15] == null ? null : String(e[15]),
			};
		}
		return out;
	}
	async funnel(q: ReportRequest, input: unknown) {
		const definition = validFunnel(input);
		const crossSession = Boolean(definition.crossSession && definition.counting === "visitors");
		const includeEngagement = definition.steps.some((s) => s.scrollThreshold !== undefined);
		const needProps = definition.steps.some((s) => Boolean(s.condition));
		const step0 = definition.steps[0]!;
		const canPushdown =
			!crossSession &&
			!includeEngagement &&
			!step0.condition &&
			step0.match !== "glob" &&
			step0.scrollThreshold === undefined;
		const fetched = await this.readConcurrent(q.teamId, async (conn, db) => {
			const timer = setTimeout(() => conn.interrupt(), 15000);
			try {
				return await this.fetchJourneys(
					q,
					"forward",
					includeEngagement,
					crossSession,
					definition.windowMinutes,
					conn,
					db,
					canPushdown ? { step0, needProps } : undefined,
					needProps,
				);
			} finally {
				clearTimeout(timer);
			}
		});
		if (this.request.getStore()?.signal?.aborted) throw new HttpError(499, "Analytics request cancelled");
		return funnelResult(this.mapJourneys(fetched.rows), definition, q, Date.now(), fetched.precomputed);
	}
	async explore(q: ReportRequest, input: unknown) {
		const request = validExplore(input);
		const fetched = await this.readConcurrent(q.teamId, async (conn, db) => {
			const timer = setTimeout(() => conn.interrupt(), 15000);
			try {
				return await this.fetchJourneys(q, request.direction, false, false, 0, conn, db, undefined, false);
			} finally {
				clearTimeout(timer);
			}
		});
		if (this.request.getStore()?.signal?.aborted) throw new HttpError(499, "Analytics request cancelled");
		return exploreResult(this.mapJourneys(fetched.rows), request);
	}
	async retention(
		q: Omit<ReportRequest, "interval"> & {
			interval: RetentionInterval;
			maxBuckets: number;
			cohortEvent: RetentionEventSpec;
			returnEvent: RetentionEventSpec;
			identityMode?: "cookieless" | "browser";
		},
	) {
		return this.readConcurrent(q.teamId, async (conn, baseDb) => {
			const db = this.readScope(baseDb, q.start);
			const tableSources = buildPrunedTableSources(baseDb, this.coldMeta.get(baseDb), q.start, undefined, q.siteId);
			const timer = setTimeout(() => conn.interrupt(), 15000);
			try {
				return await queryRetention(
					conn,
					db,
					{
						siteId: q.siteId,
						start: q.start,
						end: q.end,
						timezone: q.timezone,
						filters: q.filters,
						goalDefinitions: q.goalDefinitions,
						identityMode: q.identityMode,
						includeImported: q.includeImported,
					},
					{
						interval: q.interval,
						maxBuckets: q.maxBuckets,
						cohortEvent: q.cohortEvent,
						returnEvent: q.returnEvent,
					},
					tableSources,
				);
			} finally {
				clearTimeout(timer);
			}
		});
	}
	/** Web Vitals p75, distribution and samples; a trend when the request names an interval. */
	async webVitals(q: ReportRequest) {
		return this.readConcurrent(q.teamId, async (conn, baseDb) => {
			const db = this.readScope(baseDb, q.start);
			const tableSources = buildPrunedTableSources(baseDb, this.coldMeta.get(baseDb), q.start, q.end, q.siteId);
			const timer = setTimeout(() => conn.interrupt(), 15000);
			try { return await queryWebVitals(conn, db, q, tableSources); }
			finally { clearTimeout(timer); }
		});
	}
	/** One Web Vitals metric ranked by a fixed dimension; options are validated before queueing. */
	async webVitalsBreakdown(q: ReportRequest, input: Record<string, unknown>) {
		const options = validWebVitalsBreakdown(input);
		return this.readConcurrent(q.teamId, async (conn, baseDb) => {
			const db = this.readScope(baseDb, q.start);
			const tableSources = buildPrunedTableSources(baseDb, this.coldMeta.get(baseDb), q.start, q.end, q.siteId);
			const timer = setTimeout(() => conn.interrupt(), 15000);
			try { return await queryWebVitalsBreakdown(conn, db, q, options, tableSources); }
			finally { clearTimeout(timer); }
		});
	}
	/** JavaScript error issues grouped by fingerprint; options are validated before queueing. */
	async errors(q: ReportRequest, input: Record<string, unknown>) {
		const options = validErrorsOptions(input);
		return this.readConcurrent(q.teamId, async (conn, baseDb) => {
			const db = this.readScope(baseDb, q.start);
			const tableSources = buildPrunedTableSources(baseDb, this.coldMeta.get(baseDb), q.start, q.end, q.siteId);
			const timer = setTimeout(() => conn.interrupt(), 15000);
			try { return await queryErrors(conn, db, q, options, tableSources); }
			finally { clearTimeout(timer); }
		});
	}
	/** One error issue: frames, breakdowns and recent occurrences. */
	async errorIssue(q: ReportRequest, fingerprint: unknown) {
		const print = validErrorFingerprint(fingerprint);
		return this.readConcurrent(q.teamId, async (conn, baseDb) => {
			const db = this.readScope(baseDb, q.start);
			const tableSources = buildPrunedTableSources(baseDb, this.coldMeta.get(baseDb), q.start, q.end, q.siteId);
			const timer = setTimeout(() => conn.interrupt(), 15000);
			try { return await queryErrorIssue(conn, db, q, print, tableSources); }
			finally { clearTimeout(timer); }
		});
	}
	async deleteSiteData(teamId: string, siteId: string) {
		return this.serial(async () => {
			const db = await this.catalog(teamId);
			await this.nativeMigration?.fence(db);
			let hot: Awaited<ReturnType<typeof deleteSiteAnalytics>>;
			try {
				hot = await deleteSiteAnalytics(this.connection, db, siteId);
			} finally {
				await dropSessionRollup(this.connection, db);
				// Always invalidate RAM caches even if post-COMMIT checkpointCatalog throws.
				this.invalidateTeamCache(db);
			}
			try {
				const cold = await deleteSiteFromColdPartitions(this.connection, db, this.dir, this.storageOptions, siteId);
				this.coldMeta.set(db, cold.meta);
				if (cold.result.tombstonedPartitions > 0) {
					this.queueColdCompaction(db, teamId);
				}
				return {
					events: hot.events + cold.result.removedEvents,
					sessions: hot.sessions + cold.result.removedSessions,
					bots: hot.bots,
				};
			} catch (err) {
				const meta = await rebuildTieredViews(this.connection, db, this.dir).catch(() => undefined);
				if (meta) this.coldMeta.set(db, meta);
				await dropSessionRollup(this.connection, db);
				this.rollupStates.delete(db);
				throw err;
			}
		}, "write", teamId);
	}
	async pruneSiteRetention(teamId: string, siteId: string, retentionDays: number, now = Date.now()) {
		return this.serial(async () => {
			const db = await this.catalog(teamId);
			await this.nativeMigration?.fence(db);
			let hot: Awaited<ReturnType<typeof pruneSiteRetention>>;
			try {
				hot = await pruneSiteRetention(this.connection, db, siteId, retentionDays, now);
			} finally {
				await dropSessionRollup(this.connection, db);
				// Always invalidate RAM caches even if post-COMMIT checkpointCatalog throws.
				this.invalidateTeamCache(db);
			}
			try {
				const cold = await pruneColdPartitionsForRetention(
					this.connection,
					db,
					this.dir,
					this.storageOptions,
					siteId,
					hot.cutoff,
				);
				this.coldMeta.set(db, cold.meta);
				return {
					...hot,
					deletedEvents: hot.deletedEvents + cold.result.removedEvents,
					deletedSessions: hot.deletedSessions + cold.result.removedSessions,
				};
			} catch (err) {
				const meta = await rebuildTieredViews(this.connection, db, this.dir).catch(() => undefined);
				if (meta) this.coldMeta.set(db, meta);
				await dropSessionRollup(this.connection, db);
				this.rollupStates.delete(db);
				throw err;
			}
		}, "background", teamId);
	}
	/** Phase 2 cold tiering: archive completed UTC days older than `hotRetentionDays` to sorted Zstd Parquet. */
	async archiveColdDays(
		teamId: string,
		options: { hotRetentionDays?: number; now?: number; maxDaysPerRun?: number } = {},
	): Promise<ColdArchiveResult> {
		return this.serial(async () => {
			const db = await this.catalog(teamId);
			await this.nativeMigration?.fence(db);
			try {
				const { result, meta } = await archiveColdDaysImpl(this.connection, db, this.dir, this.storageOptions, {
					hotRetentionDays: options.hotRetentionDays ?? this.coldArchiveDays ?? 7,
					now: options.now,
					maxDaysPerRun: options.maxDaysPerRun,
				});
				this.coldMeta.set(db, meta);
				if (result.archivedEvents + result.archivedSessions > 0) {
					// Preserve rollupStates across cold archiving so subsequent ingestMany keeps syncing incrementally.
					this.invalidateTeamCache(db, true);
				}
				return result;
			} catch (err) {
				const meta = await rebuildTieredViews(this.connection, db, this.dir).catch(() => undefined);
				if (meta) this.coldMeta.set(db, meta);
				this.invalidateTeamCache(db);
				throw err;
			}
		}, "background", teamId);
	}
	/** Rewrites any tombstoned shared cold Parquet partitions to physically erase deleted site rows. */
	async compactColdPartitions(teamId: string, maxPartitionsPerRun = 8) {
		return this.serial(async () => {
			const db = await this.catalog(teamId);
			await this.nativeMigration?.fence(db);
			try {
				const res = await compactColdPartitionsImpl(this.connection, db, this.dir, this.storageOptions, maxPartitionsPerRun);
				this.coldMeta.set(db, res.meta);
				if (res.compacted + res.dropped > 0) {
					await dropSessionRollup(this.connection, db);
					this.rollupStates.delete(db);
				}
				return { compacted: res.compacted, dropped: res.dropped, pendingCompactions: res.meta.pendingCompactions };
			} catch (err) {
				const meta = await rebuildTieredViews(this.connection, db, this.dir).catch(() => undefined);
				if (meta) this.coldMeta.set(db, meta);
				await dropSessionRollup(this.connection, db);
				this.rollupStates.delete(db);
				throw err;
			}
		}, "background", teamId);
	}
	/** Returns hot vs cold Parquet storage metrics for a team. */
	async coldTierStats(teamId: string): Promise<ColdTierStats> {
		return this.serial(async () => {
			const db = await this.catalog(teamId);
			return getColdTierStats(this.connection, db);
		}, "light");
	}
	async exportPlausibleCsvTables(teamId: string, siteId: string, range: { start: number; end: number; timezone: string }) {
		return this.serial(async () => {
			const baseDb = await this.catalog(teamId), db = this.readScope(baseDb, range.start);
			const timer = setTimeout(() => this.connection.interrupt(), 30000);
			try {
				return await exportPlausibleCsvTables(this.connection, db, siteId, range);
			} finally {
				clearTimeout(timer);
			}
		}, "read");
	}
	async exportRawEvents(teamId: string, siteId: string, range: { start: number; end: number }, format: "csv" | "ndjson", limit?: number, hiddenProperties?: string[]) {
		return this.serial(async () => {
			const baseDb = await this.catalog(teamId), db = this.readScope(baseDb, range.start);
			const timer = setTimeout(() => this.connection.interrupt(), 30000);
			try {
				return await exportRawEvents(this.connection, db, siteId, range, format, limit, hiddenProperties);
			} finally {
				clearTimeout(timer);
			}
		}, "read");
	}
	async exportFullBreakdownCsv(q: ReportRequest, options: FullBreakdownExportOptions) {
		return this.serial(async () => {
			const baseDb = await this.catalog(q.teamId), db = this.readScope(baseDb, q.start);
			const timer = setTimeout(() => this.connection.interrupt(), 30000);
			try {
				return await exportFullBreakdownCsv(this.connection, db, q, options);
			} finally {
				clearTimeout(timer);
			}
		}, "read");
	}
  async repairDimensions(q: ReportRequest, input: unknown) {
    return this.serial(async () => {
      const db=await this.catalog(q.teamId), timer = setTimeout(() => this.connection.interrupt(), 15000);
      try {
        await this.nativeMigration?.fence(db);
        if (await hasColdOverlap(this.connection, db, q.siteId, q.start - SESSION_WINDOW_MS, q.end)) {
          throw new HttpError(409, "Cannot repair dimensions across cold-archived Parquet partitions");
        }
        const res = await repairDimensions(this.connection, db, q, input);
        await dropSessionRollup(this.connection, db);
        this.invalidateTeamCache(db);
        return res;
      }
      finally { clearTimeout(timer); }
    }, "write", q.teamId);
  }
  async repairClock(q: ReportRequest, input: unknown) {
    return this.serial(async () => {
      const db=await this.catalog(q.teamId), timer = setTimeout(() => this.connection.interrupt(), 15000);
      try {
        await this.nativeMigration?.fence(db);
        if (await hasColdOverlap(this.connection, db, q.siteId, q.start - SESSION_WINDOW_MS, q.end)) {
          throw new HttpError(409, "Cannot repair clock across cold-archived Parquet partitions");
        }
        const res = await repairClock(this.connection, db, q, input);
        await dropSessionRollup(this.connection, db);
        this.invalidateTeamCache(db);
        return res;
      }
      finally { clearTimeout(timer); }
    }, "write", q.teamId);
  }
	async health() {
		return this.serial(async () => ({
			version: (await this.rows("SELECT version() AS value"))[0]?.value,
			attachedTeams: this.attached.size,
			pending: this.pending,
			queued: Object.fromEntries(Object.entries(this.lanes).map(([lane, jobs]) => [lane, jobs.length])),
			cancelled: this.cancelled,
			interrupted: this.interrupted,
			sharedTotals: this.totalHits,
		}), "light");
	}
	async summary(q: ReportRequest): Promise<SiteSummary> {
		const res = await this.batchSummaries(q.teamId, [q.siteId], q.end);
		return res[q.siteId]!;
	}
	/**
	 * Computes 24h visitor summary + 25 hourly sparkline buckets for up to 50 sites
	 * in the same team using ONE DuckDB scan instead of 2N sequential queries.
	 */
	async batchSummaries(teamId: string, siteIds: string[], end = Date.now()): Promise<Record<string, SiteSummary>> {
		if (typeof teamId !== "string" || !teamId || teamId.length > 200) throw new HttpError(400, "Invalid teamId");
		if (!Array.isArray(siteIds) || siteIds.length > 50) throw new HttpError(400, "Invalid siteIds");
		const uniqueIds = [...new Set(siteIds.filter((s) => typeof s === "string" && s.trim().length > 0 && s.trim() === s && s.length <= 200))];
		if (uniqueIds.length !== new Set(siteIds).size) throw new HttpError(400, "Invalid siteId");
		if (!Number.isSafeInteger(end) || end <= 0) throw new HttpError(400, "Invalid end");
		const start = end - 86_400_000;
		const startHour = Math.floor(start / 3_600_000);
		if (!uniqueIds.length) return {};
		return this.readConcurrent(teamId, async (conn, baseDb) => {
			const db = this.readScope(baseDb, start - 86_400_000);
			const pruned = buildPrunedTableSources(baseDb, this.coldMeta.get(baseDb), start - 86_400_000, end, uniqueIds.length === 1 ? uniqueIds[0] : undefined);
			const eventsSource = pruned?.events ?? `${db}.events`;
			const timer = setTimeout(() => conn.interrupt(), 15000);
			try {
				const inClause = uniqueIds.length === 1 ? "= ?" : `IN (${uniqueIds.map(() => "?").join(",")})`;
				const rows = await this.rowsOn(
					conn,
					`WITH scoped AS (
						SELECT site_id, visitor_id, received_at
						FROM ${eventsSource}
						WHERE site_id ${inClause} AND received_at>=? AND received_at<? AND session_id!='' AND ${excludeNonTrafficSQL()}
					),
					counts AS (
						SELECT site_id,
							count(DISTINCT visitor_id) FILTER(WHERE received_at>=?) AS visitors,
							count(DISTINCT visitor_id) FILTER(WHERE received_at<?) AS previous_visitors,
							count(DISTINCT visitor_id) FILTER(WHERE received_at>=?) AS current_visitors
						FROM scoped GROUP BY site_id
					),
					hours AS (
						SELECT site_id, floor(received_at/3600000)::BIGINT AS hour_bucket, count(DISTINCT visitor_id) AS visitors
						FROM scoped WHERE received_at>=? GROUP BY site_id, 2
					)
					SELECT 'c' kind, site_id, NULL::BIGINT AS hour_bucket, visitors, previous_visitors, current_visitors FROM counts
					UNION ALL
					SELECT 'h' kind, site_id, hour_bucket, visitors, NULL::BIGINT, NULL::BIGINT FROM hours`,
					[
						...uniqueIds,
						BigInt(start - 86_400_000),
						BigInt(end),
						BigInt(start),
						BigInt(start),
						BigInt(end - 300_000),
						BigInt(start),
					],
				);
				const countBySite = new Map<string, { visitors: number; previousVisitors: number; currentVisitors: number }>();
				const hoursBySite = new Map<string, Map<number, number>>();
				for (const r of rows) {
					const sid = String(r.site_id);
					if (r.kind === "c") {
						countBySite.set(sid, {
							visitors: Number(r.visitors || 0),
							previousVisitors: Number(r.previous_visitors || 0),
							currentVisitors: Number(r.current_visitors || 0),
						});
					} else {
						let hm = hoursBySite.get(sid);
						if (!hm) { hm = new Map(); hoursBySite.set(sid, hm); }
						hm.set(Number(r.hour_bucket), Number(r.visitors || 0));
					}
				}
				const out: Record<string, SiteSummary> = {};
				for (const sid of uniqueIds) {
					const c = countBySite.get(sid) ?? { visitors: 0, previousVisitors: 0, currentVisitors: 0 };
					const hm = hoursBySite.get(sid);
					out[sid] = {
						visitors: c.visitors,
						previousVisitors: c.previousVisitors,
						currentVisitors: c.currentVisitors,
						hours: Array.from({ length: 25 }, (_, i) => {
							const hour = startHour + i;
							return { hour: String(hour), visitors: hm?.get(hour) || 0 };
						}),
					};
				}
				return out;
			} finally { clearTimeout(timer); }
		});
	}
	/**
	 * Computes OverviewCards for up to 50 sites in one team: all native-only sites
	 * execute in ONE batched DuckDB scan (`GROUP BY site_id` + `GROUP BY site_id, bucket`),
	 * while sites with overlapping published imports fall back individually to HistoryReports.
	 */
	async teamRollup(input: {
		teamId: string;
		siteIds: string[];
		start: number;
		end: number;
		interval: "minute" | "hour" | "day" | "month";
		timezone: string;
		includeImported: boolean;
	}): Promise<{ cards: Record<string, OverviewCard | null>; errors: Record<string, string> }> {
		const { teamId, siteIds, start, end, interval, includeImported } = input;
		if (typeof teamId !== "string" || !teamId.trim() || teamId.length > 200) throw new HttpError(400, "Invalid teamId");
		if (!Array.isArray(siteIds) || siteIds.length > 50) throw new HttpError(400, "Invalid siteIds");
		const uniqueIds = [...new Set(siteIds.filter((s) => typeof s === "string" && s.trim().length > 0 && s.trim() === s && s.length <= 200))];
		if (uniqueIds.length !== new Set(siteIds).size) throw new HttpError(400, "Invalid siteId");
		if (
			!Number.isSafeInteger(start) ||
			!Number.isSafeInteger(end) ||
			start < 0 ||
			end <= start ||
			end - start > 100 * 366 * 86_400_000
		) {
			throw new HttpError(400, "Date range must be a positive interval of at most 100 years");
		}
		if (!["minute", "hour", "day", "month"].includes(interval)) throw new HttpError(400, "Invalid interval");
		const unit =
			interval === "minute"
				? 60_000
				: interval === "hour"
					? 3_600_000
					: interval === "month"
						? 28 * 86_400_000
						: 86_400_000;
		if ((end - start) / unit > 5000) {
			throw new HttpError(422, "Choose a coarser chart interval for this date range");
		}
		const timezone = validTimezone(input.timezone);
		if (!uniqueIds.length) return { cards: {}, errors: {} };
		return this.serial(async () => {
			const db = await this.catalog(teamId);
			const readDb = this.readScope(db, start);
			const fullReadDb = this.readScope(db);
			let timedOut = false;
			const timer = setTimeout(() => { timedOut = true; this.connection.interrupt(); }, 15000);
			try {
				// Identify sites that have published imports (for exact HistoryReports merge & firstEvent).
				const inClause = uniqueIds.length === 1 ? "= ?" : `IN (${uniqueIds.map(() => "?").join(",")})`;
				const importedSites = new Set<string>();
				if (includeImported) {
					const impRows = await this.rows(
						`SELECT DISTINCT m.site_id FROM ${db}.import_manifests m JOIN ${db}.import_files f ON f.import_id=m.id WHERE m.site_id ${inClause} AND m.state='published'`,
						uniqueIds,
					);
					for (const r of impRows) importedSites.add(String(r.site_id));
				}
				const nativeIds = uniqueIds.filter((id) => !importedSites.has(id));
				const cards: Record<string, OverviewCard | null> = {};
				const errors: Record<string, string> = {};
				if (nativeIds.length) {
					try {
						const natIn = nativeIds.length === 1 ? "= ?" : `IN (${nativeIds.map(() => "?").join(",")})`;
						// Warm missing siteFacts for native sites in ONE batched scan (0 SQL if already warm).
						const uncachedIds = nativeIds.filter((id) => !this.peekSiteFactsEntry(db, id));
						if (uncachedIds.length) {
							const uncIn = uncachedIds.length === 1 ? "= ?" : `IN (${uncachedIds.map(() => "?").join(",")})`;
							const boundRows = await this.rows(
								`SELECT site_id,
									min(received_at) FILTER(WHERE ${excludeNonTrafficSQL()}) first_all,
									max(received_at) FILTER(WHERE ${excludeNonTrafficSQL()}) last_all,
									min(received_at) FILTER(WHERE source_id='native' AND ${excludeNonTrafficSQL()}) first_native,
									max(received_at) FILTER(WHERE source_id='native' AND ${excludeNonTrafficSQL()}) last_native,
									bool_or(revenue_amount IS NOT NULL OR revenue_reporting_amount IS NOT NULL) has_revenue,
									bool_or(name='engagement') has_engagement
								FROM ${fullReadDb}.events WHERE site_id ${uncIn} GROUP BY site_id`,
								uncachedIds,
							);
							const byId = new Map(boundRows.map((r) => [String(r.site_id), r]));
							const toNum = (v: unknown): number | null => {
								if (v == null) return null;
								const n = Number(v);
								return Number.isFinite(n) && Math.abs(n) <= Number.MAX_SAFE_INTEGER ? n : null;
							};
							for (const sid of uncachedIds) {
								const r = byId.get(sid);
								this.setSiteFactsEntry(db, sid, {
									firstAllAt: toNum(r?.first_all),
									lastAllAt: toNum(r?.last_all),
									firstNativeAt: toNum(r?.first_native),
									lastNativeAt: toNum(r?.last_native),
									hasRevenue: Boolean(r?.has_revenue),
									hasEngagement: Boolean(r?.has_engagement),
								});
							}
						}
						// Single batched DuckDB scan for totals + time series across all native-only sites.
						const hourly = interval === "hour";
						const sessionStart = BigInt(start - SESSION_WINDOW_MS);
						const sessionEnd = BigInt(end + SESSION_WINDOW_MS);
						const asofJoin = hourly ? ` ASOF JOIN (SELECT unnest(from_json(?, '["BIGINT"]')) AS at) hb ON e.received_at>=hb.at` : "";
						const bucket =
							interval === "minute"
								? `CAST(CAST(floor(e.received_at/60000)*60000 AS BIGINT) AS VARCHAR)`
								: hourly
									? `CAST(hb.at AS VARCHAR)`
									: `strftime(${localTimestampSQL("e.received_at", start, end, timezone)},'${interval === "month" ? "%Y-%m-01" : "%Y-%m-%d"}')`;
						const nativeOnlyClause = includeImported ? "" : " AND e.source_id='native'";
						const params: DuckDBValue[] = [
							...nativeIds,
							sessionStart,
							sessionEnd,
							...(hourly ? [JSON.stringify(hourBuckets(start, end, timezone))] : []),
							...nativeIds,
							BigInt(start),
							BigInt(end),
						];
						const prunedRollup = buildPrunedTableSources(db, this.coldMeta.get(db), start, end, nativeIds.length === 1 ? nativeIds[0] : undefined);
						const rollupEvents = prunedRollup?.events ?? `${readDb}.events`;
						const rollupSessions = prunedRollup?.sessions ?? `${readDb}.sessions`;
						const rows = await this.rows(
							`WITH filtered AS MATERIALIZED (
								SELECT e.site_id, ${bucket} group_key, e.visitor_id, e.session_id, e.name,
									s.is_bounce, (s.last_behavior_at - s.started_at)/1000.0 duration
								FROM ${rollupEvents} e
								LEFT JOIN ${rollupSessions} s ON e.session_id=s.id AND s.id!='' AND s.site_id=e.site_id AND s.site_id ${natIn} AND s.last_at>=? AND s.started_at<?${asofJoin}
								WHERE e.site_id ${natIn} AND e.received_at>=? AND e.received_at<? AND (e.session_id='' OR s.id IS NOT NULL) AND ${excludeNonTrafficSQL("e")}${nativeOnlyClause}
							),
							tot_counts AS (
								SELECT site_id,
									count(DISTINCT visitor_id) FILTER(WHERE session_id!='')::HUGEINT visitors,
									count(*) FILTER(WHERE name='pageview')::HUGEINT pageviews,
									count(*)::HUGEINT events
								FROM filtered GROUP BY site_id
							),
							tot_sessions AS (
								SELECT site_id,
									count(*)::HUGEINT visits,
									count(*) FILTER(WHERE is_bounce)::HUGEINT bounces,
									coalesce(sum(duration), 0.0) duration,
									count(*)::HUGEINT bounce_visits
								FROM (SELECT DISTINCT site_id, session_id, is_bounce, duration FROM filtered WHERE session_id!='') GROUP BY site_id
							),
							ser_filtered AS (SELECT site_id, group_key, visitor_id, session_id, name, is_bounce, duration FROM filtered WHERE session_id!=''),
							ser_counts AS (
								SELECT site_id, group_key,
									count(DISTINCT visitor_id)::HUGEINT visitors,
									count(*) FILTER(WHERE name='pageview')::HUGEINT pageviews,
									count(*)::HUGEINT events
								FROM ser_filtered GROUP BY site_id, group_key
							),
							ser_sessions AS (
								SELECT site_id, group_key,
									count(*)::HUGEINT visits,
									count(*) FILTER(WHERE is_bounce)::HUGEINT bounces,
									coalesce(sum(duration), 0.0) duration,
									count(*)::HUGEINT bounce_visits
								FROM (SELECT DISTINCT site_id, group_key, session_id, is_bounce, duration FROM ser_filtered) GROUP BY site_id, group_key
							)
							SELECT '__total__' AS row_kind, tc.site_id, NULL::VARCHAR AS group_key,
								tc.visitors::VARCHAR visitors, coalesce(ts.visits, 0::HUGEINT)::VARCHAR visits, tc.pageviews::VARCHAR pageviews, tc.events::VARCHAR events,
								coalesce(ts.bounces, 0::HUGEINT)::VARCHAR bounces, coalesce(ts.duration, 0.0)::VARCHAR duration, coalesce(ts.bounce_visits, 0::HUGEINT)::VARCHAR bounce_visits
							FROM tot_counts tc LEFT JOIN tot_sessions ts USING (site_id)
							UNION ALL
							SELECT 'series' AS row_kind, sc.site_id, sc.group_key,
								sc.visitors::VARCHAR visitors, coalesce(ss.visits, 0::HUGEINT)::VARCHAR visits, sc.pageviews::VARCHAR pageviews, sc.events::VARCHAR events,
								coalesce(ss.bounces, 0::HUGEINT)::VARCHAR bounces, coalesce(ss.duration, 0.0)::VARCHAR duration, coalesce(ss.bounce_visits, 0::HUGEINT)::VARCHAR bounce_visits
							FROM ser_counts sc LEFT JOIN ser_sessions ss ON sc.site_id=ss.site_id AND sc.group_key IS NOT DISTINCT FROM ss.group_key
							ORDER BY row_kind ASC, site_id ASC, group_key ASC`,
							params,
						);
						const totalsBySite = new Map<string, Row>();
						const seriesBySite = new Map<string, Row[]>();
						for (const r of rows) {
							const sid = String(r.site_id);
							if (r.row_kind === "__total__") totalsBySite.set(sid, r);
							else {
								let arr = seriesBySite.get(sid);
								if (!arr) { arr = []; seriesBySite.set(sid, arr); }
								arr.push(r);
							}
						}
						for (const sid of nativeIds) {
							const tot = totalsBySite.get(sid);
							const visitors = tot ? Number(tot.visitors || 0) : 0;
							const visits = tot ? Number(tot.visits || 0) : 0;
							const pageviews = tot ? Number(tot.pageviews || 0) : 0;
							const events = tot ? Number(tot.events || 0) : 0;
							const bounces = tot ? Number(tot.bounces || 0) : 0;
							const bounceVisits = tot ? Number(tot.bounce_visits || 0) : 0;
							const duration = tot ? Number(tot.duration || 0) : 0;
							const facts = this.peekSiteFactsEntry(db, sid);
							const firstEvent = facts ? (includeImported ? facts.firstAllAt : facts.firstNativeAt) : null;
							const watermark = facts ? (includeImported ? facts.lastAllAt : facts.lastNativeAt) : null;
							const series = (seriesBySite.get(sid) || []).map((r) => {
								const sv = Number(r.visitors || 0), svis = Number(r.visits || 0), spv = Number(r.pageviews || 0);
								const sb = Number(r.bounces || 0), sbv = Number(r.bounce_visits || 0), sd = Number(r.duration || 0);
								return {
									date: String(r.group_key),
									visitors: sv,
									visits: svis,
									pageviews: spv,
									viewsPerVisit: svis ? spv / svis : null,
									bounceRate: sbv ? (100 * sb) / sbv : 0,
									visitDuration: svis ? sd / svis : null,
								};
							});
							cards[sid] = {
								visitors,
								visits,
								pageviews,
								events,
								bounceRate: bounceVisits ? (100 * bounces) / bounceVisits : 0,
								visitDuration: visits ? duration / visits : null,
								rawOnly: true,
								history: { included: [], excluded: [], unavailableMetrics: [], dailyAggregates: false, groupedVisitors: false },
								series,
								firstEvent,
								watermark,
							};
						}
					} catch (err) {
						if (this.request.getStore()?.signal?.aborted) throw err;
						const msg = timedOut ? "Query timed out" : err instanceof Error ? err.message : "Query failed";
						for (const sid of nativeIds) {
							cards[sid] = null;
							errors[sid] = msg;
						}
					}
				}
				for (const sid of importedSites) {
					if (this.request.getStore()?.signal?.aborted) {
						throw new HttpError(499, "Analytics request cancelled");
					}
					if (timedOut) {
						cards[sid] = null;
						errors[sid] = "Query timed out";
						continue;
					}
					try {
						const q: ReportRequest = { teamId, siteId: sid, start, end, interval, timezone, includeImported };
						cards[sid] = await this.reports(db, q, readDb).overviewCard();
					} catch (err) {
						if (this.request.getStore()?.signal?.aborted) throw err;
						cards[sid] = null;
						errors[sid] = timedOut ? "Query timed out" : err instanceof Error ? err.message : "Query failed";
					}
				}
				return { cards, errors };
			} finally { clearTimeout(timer); }
		}, "read");
	}
  /** Opt-in, authenticated operator transport. Accepts typed commands only, never SQL or paths. */
  async migration(input: unknown) {
    const m=this.nativeMigration;
    if (!m) throw new HttpError(404,'Native migration is disabled');
    const v=input as Record<string,any>;
    if (!v || typeof v!=='object' || typeof v.action!=='string' || typeof v.teamId!=='string' || !/^[a-zA-Z0-9_-]{1,200}$/.test(v.teamId)
      || typeof v.migrationId!=='string' || !/^[a-zA-Z0-9_-]{1,200}$/.test(v.migrationId)) throw new HttpError(422,'Invalid migration command');
    const sourceActions=['start','chunk','seal','read','ack','end'];
    const receiverActions=['receive-start','receive-chunk','receive-seal','apply','apply-many','end'];
    const allowed=m.options.mode==='source'?sourceActions:receiverActions;
    if (![...allowed,'status','fingerprints'].includes(v.action)) throw new HttpError(422,'Invalid migration action for owner mode');
    if (this.importRunning) throw new HttpError(409,'Wait for the active import before starting migration');
    if (v.action==='chunk' && this.pending>8) throw new HttpError(503,'Interactive analytics has priority');
    return this.serial(async()=>{
      const db=await this.catalog(v.teamId),id=v.migrationId;
      switch(v.action){
        case 'start': return m.sourceStart(db,v.teamId,id,v.cutoff);
        case 'chunk': return m.sourceChunk(db,id,v.plan,v.offset,v.limit);
        case 'seal': return m.sourceSeal(db,id,v.manifestHash);
        case 'read': return m.readFrames(db,id,v.after,v.limit);
        case 'ack': return m.acknowledge(db,id,v.cursor,v.hash);
        case 'receive-start': return m.receiveStart(db,v.teamId,id,v.manifest);
        case 'receive-chunk': { const r = await m.receiveChunk(db,id,v.chunk); await dropSessionRollup(this.connection, db); this.invalidateTeamCache(db); return r; }
        case 'receive-seal': return m.receiveSeal(db,id);
        case 'apply-many': { const r = await m.applyMany(db,id,v.frames); await dropSessionRollup(this.connection, db); this.invalidateTeamCache(db); return r; }
        case 'apply': { const r = await m.apply(db,id,v.frame); await dropSessionRollup(this.connection, db); this.invalidateTeamCache(db); return r; }
        case 'status': return m.status(db,id);
        case 'fingerprints': return m.fingerprints(db,id);
        case 'end': return m.end(db,id,v.cursor);
      }
    }, "write", v.teamId);
  }
	async close() {
		this.closed = true;
		if (this.running || this.activeReaders.size > 0 || this.pending) await new Promise<void>(resolve => { this.idle.push(resolve); this.settle(); });
    this.nativeMigration?.close();
		for (const slot of this.readPool) {
			try { slot.conn.closeSync(); } catch {}
		}
		this.readPool.length = 0;
		this.connection.closeSync();
		this.instance.closeSync();
	}
}
