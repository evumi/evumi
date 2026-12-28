import type { DuckDBConnection, DuckDBValue } from "@duckdb/node-api";
import type { Receipt } from "@evumi/shared";

type Row = Record<string, any>;

const SLICE_MS = 60_000;
const MAX_SLICES = 24;
const EXACT_SLICE_LIMIT = 4_096;
const BLOOM_HASHES = 12;
const MAX_CACHED_COVERAGE_ROWS = 2_048;

/** Fast non-cryptographic 2x32-bit hashes for Bloom filter double-hashing (zero allocations). */
function hashPair32(text: string): [number, number] {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c + ((h2 << 6) | 0) + (h2 >>> 2);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  h1 ^= h1 >>> 16;
  h1 = Math.imul(h1, 0x85ebca6b);
  h1 ^= h1 >>> 13;
  h1 = Math.imul(h1, 0xc2b2ae35);
  h1 ^= h1 >>> 16;

  h2 ^= h2 >>> 16;
  h2 = Math.imul(h2, 0xc2b2ae35);
  h2 ^= h2 >>> 13;
  h2 = Math.imul(h2, 0x27d4eb2d);
  h2 ^= h2 >>> 16;
  return [h1 >>> 0, (h2 | 1) >>> 0];
}

function floorPowerOfTwo(n: number): number {
  let p = 1;
  while ((p << 1) > 0 && (p << 1) <= n) p <<= 1;
  return p;
}

class ReceiptSlice {
  readonly startMs: number;
  readonly endMs: number;
  private exact: Set<string> | null = new Set();
  private bloom: Uint32Array | null = null;
  private bitMask = 0;
  private count = 0;

  constructor(
    bucket: number,
    private readonly bloomBits: number,
  ) {
    this.startMs = bucket * SLICE_MS;
    this.endMs = this.startMs + SLICE_MS - 1;
  }

  add(id: string) {
    if (this.exact) {
      if (this.exact.has(id)) return;
      this.exact.add(id);
      this.count = this.exact.size;
      if (this.exact.size > EXACT_SLICE_LIMIT) {
        this.promoteToBloom();
      }
      return;
    }
    this.addBloom(id);
    this.count++;
  }

  has(id: string): boolean {
    if (this.exact) return this.exact.has(id);
    const bloom = this.bloom!;
    const mask = this.bitMask;
    const [h1, h2] = hashPair32(id);
    for (let i = 0; i < BLOOM_HASHES; i++) {
      const bit = (h1 + Math.imul(i, h2)) & mask;
      if ((bloom[bit >>> 5]! & (1 << (bit & 31))) === 0) return false;
    }
    return true;
  }

  private promoteToBloom() {
    const bits = this.bloomBits;
    this.bloom = new Uint32Array(bits >>> 5);
    this.bitMask = bits - 1;
    for (const id of this.exact!) this.addBloom(id);
    this.exact = null;
  }

  private addBloom(id: string) {
    const bloom = this.bloom!;
    const mask = this.bitMask;
    const [h1, h2] = hashPair32(id);
    for (let i = 0; i < BLOOM_HASHES; i++) {
      const bit = (h1 + Math.imul(i, h2)) & mask;
      bloom[bit >>> 5]! |= 1 << (bit & 31);
    }
  }

  get size() {
    return this.count;
  }
}

/**
 * Bounded per-team time-sliced receipt deduplication filter.
 * - Zero false negatives: any event whose [t - window, t + window] overlaps pre-restart
 *   or evicted history, or matches any overlapping slice, falls back to exact DuckDB SQL.
 * - Zero false positives: every positive match is verified by DuckDB before dropping.
 * - Mutations happen ONLY after DuckDB COMMIT succeeds.
 */
export class ReceiptDedupCache {
  private initialized = false;
  private uncoveredMaxMs = Infinity;
  private slices = new Map<number, ReceiptSlice>();
  private readonly sliceBloomBits: number;
  private readonly warmRowLimit: number;
  hits = 0;
  misses = 0;
  dbFallbacks = 0;

  constructor(budgetBytes = 4 * 1024 * 1024) {
    const safeBudget = Number.isFinite(budgetBytes) && budgetBytes > 0 ? budgetBytes : 4 * 1024 * 1024;
    const clamped = Math.max(512 * 1024, Math.min(256 * 1024 * 1024, Math.floor(safeBudget)));
    // Divide budget across MAX_SLICES, rounding bit count down to power of 2 (min 65,536 bits = 8 KiB/slice).
    const bitsPerSlice = Math.max(65_536, floorPowerOfTwo(Math.floor((clamped * 8) / MAX_SLICES)));
    this.sliceBloomBits = bitsPerSlice;
    // Allow lazy post-restart warm-up when the 10-minute window fits comfortably inside budget (~20 bits/item).
    this.warmRowLimit = Math.min(2_000_000, Math.max(16_384, Math.floor((bitsPerSlice * 12) / 20)));
  }

  async ensureHydrated(
    connection: DuckDBConnection,
    db: string,
    minBatchTs: number,
    windowMs: number,
    minUncoveredMs = -Infinity,
  ): Promise<void> {
    if (this.initialized) {
      if (minUncoveredMs > this.uncoveredMaxMs) this.uncoveredMaxMs = minUncoveredMs;
      return;
    }
    const maxRow = (
      await connection.runAndReadAll(`SELECT max(received_at)::VARCHAR AS m FROM ${db}.events`)
    ).getRowObjectsJson()[0] as { m?: string | null } | undefined;
    this.initialized = true;
    if (!maxRow || maxRow.m === null || maxRow.m === undefined) {
      this.uncoveredMaxMs = minUncoveredMs;
      return;
    }
    const dbMax = Number(maxRow.m);
    this.uncoveredMaxMs = Math.max(dbMax, minUncoveredMs);
    // Lazy restart warm-up: if the incoming batch overlaps the recent post-restart window and
    // the 10-minute trailing window fits in memory, load it ONCE so steady-state O(1) starts immediately.
    if (minBatchTs - windowMs <= dbMax) {
      const warmFrom = dbMax - windowMs;
      const countRow = (
        await connection.runAndReadAll(
          `SELECT count(*)::VARCHAR AS n FROM ${db}.events WHERE received_at>=? AND received_at<=?`,
          [BigInt(warmFrom), BigInt(dbMax)],
        )
      ).getRowObjectsJson()[0] as { n?: string } | undefined;
      const count = Number(countRow?.n ?? 0);
      if (count > 0 && count <= this.warmRowLimit) {
        const reader = await connection.runAndReadAll(
          `SELECT id, received_at FROM ${db}.events WHERE received_at>=? AND received_at<=?`,
          [BigInt(warmFrom), BigInt(dbMax)],
        );
        const rows = reader.getRows();
        for (let i = 0; i < rows.length; i++) {
          const row = rows[i]!;
          this.addInternal(String(row[0]), Number(row[1]));
        }
        // Only lower uncoveredMaxMs if no slice covering >= warmFrom was evicted during warm-up.
        let minRetained = Infinity;
        for (const s of this.slices.values()) {
          if (s.startMs < minRetained) minRetained = s.startMs;
        }
        if (minRetained <= warmFrom) {
          this.uncoveredMaxMs = Math.max(warmFrom - 1, minUncoveredMs);
        }
      }
    }
  }

  /**
   * Returns true ONLY when we have mathematical certainty that `id` cannot exist in DuckDB
   * within `[receivedAt - windowMs, receivedAt + windowMs]`.
   */
  isDefinitelyAbsent(id: string, receivedAt: number, windowMs: number): boolean {
    if (!this.initialized) {
      this.dbFallbacks++;
      return false;
    }
    if (receivedAt - windowMs <= this.uncoveredMaxMs) {
      this.dbFallbacks++;
      return false;
    }
    const fromBucket = Math.floor((receivedAt - windowMs) / SLICE_MS);
    const toBucket = Math.floor((receivedAt + windowMs) / SLICE_MS);
    for (let b = fromBucket; b <= toBucket; b++) {
      const slice = this.slices.get(b);
      if (slice && slice.has(id)) {
        this.hits++;
        return false;
      }
    }
    this.misses++;
    return true;
  }

  /** Call ONLY after DuckDB COMMIT succeeds. */
  recordCommitted(rows: ReadonlyArray<{ id: string; received_at: number }>) {
    if (!this.initialized) return;
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i]!;
      this.addInternal(r.id, Number(r.received_at));
    }
  }

  private addInternal(id: string, receivedAt: number) {
    const bucket = Math.floor(receivedAt / SLICE_MS);
    let slice = this.slices.get(bucket);
    if (!slice) {
      slice = new ReceiptSlice(bucket, this.sliceBloomBits);
      this.slices.set(bucket, slice);
      while (this.slices.size > MAX_SLICES) {
        let oldestBucket = Infinity;
        for (const key of this.slices.keys()) {
          if (key < oldestBucket) oldestBucket = key;
        }
        const evicted = this.slices.get(oldestBucket)!;
        this.slices.delete(oldestBucket);
        if (evicted.endMs > this.uncoveredMaxMs) {
          this.uncoveredMaxMs = evicted.endMs;
        }
      }
    }
    slice.add(id);
  }

  reset() {
    this.initialized = false;
    this.uncoveredMaxMs = Infinity;
    this.slices.clear();
  }
}

export type CachedSession = {
  id: string;
  site_id: string;
  visitor_id: string;
  latest_visitor_id: string;
  started_at: number;
  last_at: number;
  last_behavior_at: number;
  pageviews: number;
  events: number;
  is_bounce: boolean;
  entry_page: string;
  exit_page: string;
  source: string;
  attribution: Record<string, any> | null;
};

function cloneSession(s: CachedSession): Row {
  return {
    id: s.id,
    site_id: s.site_id,
    visitor_id: s.visitor_id,
    latest_visitor_id: s.latest_visitor_id,
    started_at: s.started_at,
    last_at: s.last_at,
    last_behavior_at: s.last_behavior_at,
    pageviews: s.pageviews,
    events: s.events,
    is_bounce: s.is_bounce,
    entry_page: s.entry_page,
    exit_page: s.exit_page,
    source: s.source,
    attribution: s.attribution ? { ...s.attribution } : null,
  };
}

export function visitorKey(siteId: string, visitorId: string): string {
  return `${siteId}\0${visitorId}`;
}

/**
 * Bounded per-team active 30-minute window session cache for the single writer process.
 * Eliminates repeated DuckDB `SELECT * FROM sessions` scans on steady-state ingestion while
 * keeping commit/rollback transactional safety and exact DB fallback on cold starts or eviction.
 */
export class ActiveSessionCache {
  private initialized = false;
  private uncoveredMaxLastAt = Infinity;
  private byId = new Map<string, CachedSession>();
  private byVisitor = new Map<string, Set<CachedSession>>();
  /** Secondary index on initial `visitor_id` (only when `visitor_id !== latest_visitor_id`) for origin lookups across UTC salt rotation. */
  private byInitialVisitor = new Map<string, Set<CachedSession>>();
  private maxObservedTs = -Infinity;
  private readonly maxSessions: number;
  hits = 0;
  dbFallbacks = 0;

  constructor(maxSessions = 50_000) {
    this.maxSessions =
      Number.isFinite(maxSessions) && maxSessions >= 10
        ? Math.min(5_000_000, Math.floor(maxSessions))
        : 50_000;
  }

  get size() {
    return this.byId.size;
  }

  async ensureHydrated(
    connection: DuckDBConnection,
    db: string,
    minBatchTs: number,
    sessionWindowMs: number,
    resolveLegacyAttribution: (legacy: Row[]) => Promise<void>,
    minUncoveredLastAt = -Infinity,
  ): Promise<void> {
    if (this.initialized) {
      if (minUncoveredLastAt > this.uncoveredMaxLastAt) {
        this.uncoveredMaxLastAt = minUncoveredLastAt;
      }
      return;
    }
    const maxRow = (
      await connection.runAndReadAll(`SELECT max(last_at)::VARCHAR AS m FROM ${db}.sessions`)
    ).getRowObjectsJson()[0] as { m?: string | null } | undefined;
    this.initialized = true;
    if (!maxRow || maxRow.m === null || maxRow.m === undefined) {
      this.uncoveredMaxLastAt = minUncoveredLastAt;
      return;
    }
    const dbMax = Number(maxRow.m);
    this.uncoveredMaxLastAt = Math.max(dbMax, minUncoveredLastAt);
    this.maxObservedTs = Math.max(this.maxObservedTs, dbMax);
    const warmFrom = minBatchTs - sessionWindowMs;
    if (warmFrom <= dbMax) {
      const countRow = (
        await connection.runAndReadAll(
          `SELECT count(*)::VARCHAR AS n FROM ${db}.sessions WHERE last_at>=?`,
          [BigInt(warmFrom)],
        )
      ).getRowObjectsJson()[0] as { n?: string } | undefined;
      const count = Number(countRow?.n ?? 0);
      if (count === 0) {
        this.uncoveredMaxLastAt = Math.max(warmFrom - 1, minUncoveredLastAt);
      } else if (count <= Math.floor(this.maxSessions * 0.8)) {
        const rows = (
          await connection.runAndReadAll(
            `SELECT * FROM ${db}.sessions WHERE last_at>=?`,
            [BigInt(warmFrom)],
          )
        ).getRowObjectsJson() as Row[];
        const legacy = rows.filter((s) => !s.attribution);
        if (legacy.length) await resolveLegacyAttribution(legacy);
        for (const r of rows) {
          this.putInternal(this.normalizeRow(r));
        }
        this.uncoveredMaxLastAt = Math.max(warmFrom - 1, minUncoveredLastAt);
      }
    }
  }

  /**
   * True when every session in DuckDB with `last_at >= minBatchTs - sessionWindowMs`
   * is guaranteed to reside in `byVisitor`.
   */
  coversWindow(minBatchTs: number, sessionWindowMs: number): boolean {
    return this.initialized && minBatchTs - sessionWindowMs > this.uncoveredMaxLastAt;
  }

  /** Returns cloned candidate sessions from RAM for the given `(siteId, visitorId)` keys. */
  getCandidates(siteIds: readonly string[], visitors: readonly string[]): Row[] {
    const seen = new Set<string>();
    const out: Row[] = [];
    for (let si = 0; si < siteIds.length; si++) {
      const site = siteIds[si]!;
      for (let vi = 0; vi < visitors.length; vi++) {
        const group = this.byVisitor.get(visitorKey(site, visitors[vi]!));
        if (!group) continue;
        for (const session of group) {
          if (seen.has(session.id)) continue;
          seen.add(session.id);
          out.push(cloneSession(session));
        }
      }
    }
    this.hits++;
    return out;
  }

  /** Returns cloned candidate sessions from RAM for exact deduplicated `siteId\0visitorId` keys (O(pairs) instead of O(sites×visitors)). */
  getCandidatesForKeys(keys: Iterable<string>): Row[] {
    const seen = new Set<string>();
    const out: Row[] = [];
    for (const key of keys) {
      const group = this.byVisitor.get(key);
      if (!group) continue;
      for (const session of group) {
        if (seen.has(session.id)) continue;
        seen.add(session.id);
        out.push(cloneSession(session));
      }
    }
    this.hits++;
    return out;
  }

  /** Looks up the latest session matching a payment origin token from RAM (checking both `latest_visitor_id` and initial `visitor_id`). */
  findOriginInCache(
    siteId: string,
    visitorIds: readonly string[],
    originAt: number,
    sessionWindowMs: number,
    originSkewMs: number,
    maxColdSessionTs = -Infinity,
  ): { session?: Row; definitive: boolean } {
    let best: CachedSession | undefined;
    const checkGroup = (group: Set<CachedSession> | undefined) => {
      if (!group) return;
      for (const s of group) {
        if (
          s.last_at >= originAt - sessionWindowMs &&
          s.started_at <= originAt + originSkewMs &&
          (!best || s.started_at > best.started_at)
        ) {
          best = s;
        }
      }
    };
    for (const vid of visitorIds) {
      const key = visitorKey(siteId, vid);
      checkGroup(this.byVisitor.get(key));
      checkGroup(this.byInitialVisitor.get(key));
    }
    const definitive =
      this.coversWindow(originAt, sessionWindowMs) &&
      originAt - sessionWindowMs > maxColdSessionTs;
    return { session: best ? cloneSession(best) : undefined, definitive };
  }

  /** Call ONLY after DuckDB COMMIT succeeds. */
  applyCommitted(
    upserted: ReadonlyArray<Row>,
    deletedIds: ReadonlyArray<string>,
    maxBatchTs: number,
    sessionWindowMs: number,
  ) {
    if (!this.initialized) return;
    if (maxBatchTs > this.maxObservedTs) this.maxObservedTs = maxBatchTs;
    for (let i = 0; i < deletedIds.length; i++) {
      this.deleteInternal(deletedIds[i]!);
    }
    for (let i = 0; i < upserted.length; i++) {
      this.putInternal(this.normalizeRow(upserted[i]!));
    }
    this.evictIfNeeded(sessionWindowMs);
  }

  /** Opportunistically cache rows fetched from DuckDB on fallback without lowering uncoveredMaxLastAt. */
  seedFromDb(rows: ReadonlyArray<Row>, sessionWindowMs: number) {
    if (!this.initialized || !rows.length) return;
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i]!;
      if (!this.byId.has(r.id)) this.putInternal(this.normalizeRow(r));
    }
    this.evictIfNeeded(sessionWindowMs);
  }

  private normalizeRow(r: Row): CachedSession {
    const attr =
      typeof r.attribution === "string"
        ? JSON.parse(r.attribution)
        : r.attribution
          ? { ...r.attribution }
          : null;
    return {
      id: String(r.id),
      site_id: String(r.site_id),
      visitor_id: String(r.visitor_id),
      latest_visitor_id: String(r.latest_visitor_id),
      started_at: Number(r.started_at),
      last_at: Number(r.last_at),
      last_behavior_at: Number(r.last_behavior_at),
      pageviews: Number(r.pageviews),
      events: Number(r.events),
      is_bounce: Boolean(r.is_bounce),
      entry_page: String(r.entry_page ?? ""),
      exit_page: String(r.exit_page ?? ""),
      source: String(r.source ?? ""),
      attribution: attr,
    };
  }

  private putInternal(session: CachedSession) {
    const prev = this.byId.get(session.id);
    if (prev) {
      this.removeVisitorIndex(prev);
      this.byId.delete(session.id);
    }
    this.byId.set(session.id, session);
    const k = visitorKey(session.site_id, session.latest_visitor_id);
    let set = this.byVisitor.get(k);
    if (!set) {
      set = new Set();
      this.byVisitor.set(k, set);
    }
    set.add(session);
    if (session.visitor_id !== session.latest_visitor_id) {
      const ik = visitorKey(session.site_id, session.visitor_id);
      let iset = this.byInitialVisitor.get(ik);
      if (!iset) {
        iset = new Set();
        this.byInitialVisitor.set(ik, iset);
      }
      iset.add(session);
    }
  }

  private deleteInternal(id: string) {
    const prev = this.byId.get(id);
    if (!prev) return;
    this.removeVisitorIndex(prev);
    this.byId.delete(id);
  }

  private removeVisitorIndex(s: CachedSession) {
    const k = visitorKey(s.site_id, s.latest_visitor_id);
    const set = this.byVisitor.get(k);
    if (set) {
      set.delete(s);
      if (set.size === 0) this.byVisitor.delete(k);
    }
    if (s.visitor_id !== s.latest_visitor_id) {
      const ik = visitorKey(s.site_id, s.visitor_id);
      const iset = this.byInitialVisitor.get(ik);
      if (iset) {
        iset.delete(s);
        if (iset.size === 0) this.byInitialVisitor.delete(ik);
      }
    }
  }

  private evictIfNeeded(sessionWindowMs: number) {
    if (this.byId.size <= this.maxSessions) return;
    // Pass 1: Evict expired sessions (last_at < maxObservedTs - sessionWindowMs) first so active sessions stay hot.
    const expiryCutoff = this.maxObservedTs - sessionWindowMs;
    if (Number.isFinite(expiryCutoff)) {
      for (const session of this.byId.values()) {
        if (session.last_at < expiryCutoff) {
          this.deleteInternal(session.id);
          if (session.last_at > this.uncoveredMaxLastAt) {
            this.uncoveredMaxLastAt = session.last_at;
          }
          if (this.byId.size <= this.maxSessions) return;
        }
      }
    }
    // Pass 2: If still above cap, evict LRU (oldest-touched) entries.
    while (this.byId.size > this.maxSessions) {
      const oldest = this.byId.values().next().value;
      if (!oldest) break;
      this.deleteInternal(oldest.id);
      if (oldest.last_at > this.uncoveredMaxLastAt) {
        this.uncoveredMaxLastAt = oldest.last_at;
      }
    }
  }

  reset() {
    this.initialized = false;
    this.uncoveredMaxLastAt = Infinity;
    this.byId.clear();
    this.byVisitor.clear();
    this.byInitialVisitor.clear();
    this.maxObservedTs = -Infinity;
  }
}

type CoverageRange = { siteId: string; startAt: number; endAt: number };

/**
 * Per-team cache of `source_coverage` and `import_native_precedence`.
 * For teams without published imports (the vast majority), skips 100% of per-batch coverage SQL queries.
 */
export class CoverageCache {
  private loaded = false;
  private overflowed = false;
  private coverage: CoverageRange[] = [];
  private precedence: CoverageRange[] = [];

  async filterEvents(
    connection: DuckDBConnection,
    db: string,
    events: Receipt[],
  ): Promise<Receipt[]> {
    if (!events.length) return events;
    if (!this.loaded) {
      await this.load(connection, db);
    }
    if (!this.overflowed) {
      if (!this.coverage.length) return events;
      return events.filter(
        (e) => !this.inside(this.coverage, e) || this.inside(this.precedence, e),
      );
    }
    let minTs = events[0]!.receivedAt;
    let maxTs = minTs;
    for (let i = 1; i < events.length; i++) {
      const t = events[i]!.receivedAt;
      if (t < minTs) minTs = t;
      if (t > maxTs) maxTs = t;
    }
    const bounds: DuckDBValue[] = [BigInt(maxTs), BigInt(minTs)];
    const coverage = (
      await connection.runAndReadAll(
        `SELECT site_id,start_at,end_at FROM ${db}.source_coverage WHERE start_at<=? AND end_at>?`,
        bounds,
      )
    ).getRowObjectsJson() as Row[];
    if (!coverage.length) return events;
    const precedence = (
      await connection.runAndReadAll(
        `SELECT site_id,start_at,end_at FROM ${db}.import_native_precedence WHERE start_at<=? AND end_at>?`,
        bounds,
      )
    ).getRowObjectsJson() as Row[];
    const insideRaw = (ranges: Row[], e: Receipt) =>
      ranges.some(
        (c) =>
          c.site_id === e.siteId &&
          e.receivedAt >= Number(c.start_at) &&
          e.receivedAt < Number(c.end_at),
      );
    return events.filter((e) => !insideRaw(coverage, e) || insideRaw(precedence, e));
  }

  private inside(ranges: readonly CoverageRange[], e: Receipt): boolean {
    for (let i = 0; i < ranges.length; i++) {
      const c = ranges[i]!;
      if (c.siteId === e.siteId && e.receivedAt >= c.startAt && e.receivedAt < c.endAt) {
        return true;
      }
    }
    return false;
  }

  private async load(connection: DuckDBConnection, db: string) {
    const covRows = (
      await connection.runAndReadAll(
        `SELECT site_id,start_at,end_at FROM ${db}.source_coverage LIMIT ${MAX_CACHED_COVERAGE_ROWS + 1}`,
      )
    ).getRowObjectsJson() as Row[];
    if (covRows.length > MAX_CACHED_COVERAGE_ROWS) {
      this.overflowed = true;
      this.loaded = true;
      return;
    }
    this.coverage = covRows.map((r) => ({
      siteId: String(r.site_id),
      startAt: Number(r.start_at),
      endAt: Number(r.end_at),
    }));
    if (this.coverage.length) {
      const precRows = (
        await connection.runAndReadAll(
          `SELECT site_id,start_at,end_at FROM ${db}.import_native_precedence LIMIT ${MAX_CACHED_COVERAGE_ROWS + 1}`,
        )
      ).getRowObjectsJson() as Row[];
      if (precRows.length > MAX_CACHED_COVERAGE_ROWS) {
        this.overflowed = true;
        this.loaded = true;
        return;
      }
      this.precedence = precRows.map((r) => ({
        siteId: String(r.site_id),
        startAt: Number(r.start_at),
        endAt: Number(r.end_at),
      }));
    } else {
      this.precedence = [];
    }
    this.overflowed = false;
    this.loaded = true;
  }

  invalidate() {
    this.loaded = false;
    this.overflowed = false;
    this.coverage = [];
    this.precedence = [];
  }
}

export type ColumnSpec = {
  name: string;
  dataType: string;
  hasDefault: boolean;
  nullable: boolean;
};

export type AppenderTablePlan = {
  catalog: string | null;
  schema: string | null;
  columns: ColumnSpec[];
  fastKind: "events_v1" | "sessions_v1" | "generic";
};

export type TeamIngestCache = {
  dedup: ReceiptDedupCache;
  sessions: ActiveSessionCache;
  coverage: CoverageCache;
  tablePlans: Map<string, AppenderTablePlan>;
};

export function createTeamIngestCache(options: {
  dedupBudgetBytes?: number;
  maxSessions?: number;
} = {}): TeamIngestCache {
  return {
    dedup: new ReceiptDedupCache(options.dedupBudgetBytes),
    sessions: new ActiveSessionCache(options.maxSessions),
    coverage: new CoverageCache(),
    tablePlans: new Map(),
  };
}
