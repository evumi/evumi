import { deflateRawSync } from "node:zlib";
import { segmentFilters, siteGoals, sitePreferences, type ControlDatabase } from "@evumi/db";
import {
  HttpError,
  expandSegmentFilters,
  object,
  validBreakdownOrder,
  validDimension,
  validateReport,
} from "@evumi/shared";
import {
  deleteSiteControl,
  getSiteRetentionDays,
  listSitesWithRetention,
  setSiteCollectionEnabled,
  setSiteRetentionDays,
} from "../../../../packages/db/src/site-lifecycle";
import type {
  SiteDeleteResult,
  SiteFullBreakdownExportResult,
  SitePlausibleExportResult,
  SitePurgeResult,
  SiteRawEventsExportResult,
  SiteRetentionPolicy,
} from "../../../../packages/shared/src/retention";
import type { AnalyticsClient } from "./analytics";

const MS_PER_DAY = 86_400_000;
const MAX_RANGE_MS = 100 * 366 * MS_PER_DAY;
const DEFAULT_SWEEP_INTERVAL_MS = MS_PER_DAY;
const MAX_EXPORT_BYTES = 64 * 1024 * 1024;
const DEFAULT_RAW_LIMIT = 250_000;
const MAX_RAW_LIMIT = 250_000;
const DEFAULT_BREAKDOWN_LIMIT = 50_000;
const MAX_BREAKDOWN_LIMIT = 50_000;

export type ZipEntryInput = {
  name: string;
  data: Uint8Array | Buffer | string;
};

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

/** Standard IEEE 802.3 CRC-32 checksum. */
export function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    crc = CRC32_TABLE[(crc ^ data[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function dosDateTime(date: Date): { time: number; date: number } {
  const year = Math.max(1980, Math.min(2107, date.getUTCFullYear()));
  const month = date.getUTCMonth() + 1;
  const day = date.getUTCDate();
  const hours = date.getUTCHours();
  const minutes = date.getUTCMinutes();
  const seconds = Math.floor(date.getUTCSeconds() / 2);
  return {
    time: ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | (seconds & 0x1f),
    date: (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f),
  };
}

/**
 * Builds a PKWARE ZIP 2.0 compatible archive using DEFLATE (with automatic
 * STORE fallback when incompressible), UTF-8 entry names, Unix regular-file
 * permissions, and exact CRC-32 checksums. Verified to round-trip cleanly
 * through `yauzl` / `@evumi/imports` `readBundle()`.
 */
export function buildZipArchive(
  entries: readonly ZipEntryInput[],
  modifiedAt = new Date(),
): Buffer {
  if (entries.length > 0xffff) {
    throw new HttpError(413, "Too many entries for ZIP archive");
  }
  const { time: dosTime, date: dosDate } = dosDateTime(modifiedAt);
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  const seen = new Set<string>();

  for (const entry of entries) {
    const name = entry.name;
    if (
      !name ||
      name.startsWith("/") ||
      name.includes("\\") ||
      name.split("/").some((part) => part === "" || part === "." || part === "..") ||
      seen.has(name)
    ) {
      throw new HttpError(400, "Invalid ZIP member name");
    }
    seen.add(name);

    const nameBuf = Buffer.from(name, "utf8");
    if (nameBuf.length > 300) {
      throw new HttpError(400, "ZIP member name is too long");
    }
    const raw =
      typeof entry.data === "string"
        ? Buffer.from(entry.data, "utf8")
        : Buffer.from(entry.data.buffer, entry.data.byteOffset, entry.data.byteLength);
    const checksum = crc32(raw);

    const deflated = raw.length > 0 ? deflateRawSync(raw) : Buffer.alloc(0);
    const useDeflate = raw.length > 0 && deflated.length < raw.length;
    const method = useDeflate ? 8 : 0;
    const payload = useDeflate ? deflated : raw;

    // Local File Header (30 bytes + filename)
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // signature
    localHeader.writeUInt16LE(20, 4); // version needed (2.0)
    localHeader.writeUInt16LE(0x0800, 6); // general purpose flags: UTF-8
    localHeader.writeUInt16LE(method, 8); // compression method
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(raw.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra field length

    localParts.push(localHeader, nameBuf, payload);

    // Central Directory Header (46 bytes + filename)
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // signature
    centralHeader.writeUInt16LE(0x0314, 4); // version made by: Unix + 2.0
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(0x0800, 8); // UTF-8 flag
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(raw.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra length
    centralHeader.writeUInt16LE(0, 32); // comment length
    centralHeader.writeUInt16LE(0, 34); // disk number start
    centralHeader.writeUInt16LE(0, 36); // internal file attrs
    centralHeader.writeUInt32LE((0o100644 << 16) >>> 0, 38); // Unix regular file
    centralHeader.writeUInt32LE(offset, 42); // local header offset

    centralParts.push(centralHeader, nameBuf);

    offset += localHeader.length + nameBuf.length + payload.length;
    if (offset > 0xffffffff) {
      throw new HttpError(413, "ZIP archive exceeds 4 GiB limit");
    }
  }

  const centralDirectory = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // EOCD signature
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // central dir disk
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirectory.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20); // comment length

  return Buffer.concat([...localParts, centralDirectory, eocd]);
}

function safeFileSegment(value: string): string {
  const cleaned = value.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "");
  return cleaned.slice(0, 80) || "export";
}

function parseTimestamp(raw: unknown, fallback: number, name: string): number {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new HttpError(400, `Invalid ${name} timestamp`);
  }
  return n;
}

function parseExportRange(
  range: { start?: unknown; end?: unknown } | undefined,
  nowMs: number,
): { start: number; end: number } {
  const end = parseTimestamp(range?.end, nowMs, "end");
  const start = parseTimestamp(
    range?.start,
    Math.max(0, end - 365 * MS_PER_DAY),
    "start",
  );
  if (start >= end || end - start > MAX_RANGE_MS) {
    throw new HttpError(
      400,
      "Date range must be a positive interval of at most 100 years",
    );
  }
  return { start, end };
}

function normalizeRawFormat(raw: unknown): "csv" | "ndjson" {
  if (raw === undefined || raw === null || raw === "" || raw === "csv" || raw === "events-csv") {
    return "csv";
  }
  if (raw === "ndjson" || raw === "events-ndjson") {
    return "ndjson";
  }
  throw new HttpError(400, "Export format must be csv or ndjson");
}

export type SiteLifecycleDeps = {
  db: ControlDatabase;
  analytics: AnalyticsClient;
  now?: () => number;
  sweepIntervalMs?: number;
};

export type RetentionSweepResult = {
  skipped: boolean;
  reason?: "already_running" | "interval_not_elapsed";
  swept: number;
  failed: number;
  results: SitePurgeResult[];
};

export type ZipExportDownload = {
  filename: string;
  contentType: "application/zip";
  bytes: Buffer;
  files: number;
  startDate: string;
  endDate: string;
};

export type TextExportDownload = {
  filename: string;
  contentType: string;
  content: string;
  rows: number;
  truncated: boolean;
};

export type SiteLifecycleService = ReturnType<typeof createSiteLifecycleService>;

export function createSiteLifecycleService(deps: SiteLifecycleDeps) {
  const { db, analytics } = deps;
  const now = deps.now ?? Date.now;
  const sweepIntervalMs = deps.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS;

  let sweeping = false;
  let lastSweepAt: number | null = null;

  async function deleteSiteInternal(
    siteId: string,
    teamId: string,
  ): Promise<SiteDeleteResult> {
    // Stop intake immediately before purging DuckDB so new events cannot race deletion.
    const previousCollectionEnabled = setSiteCollectionEnabled(
      db,
      siteId,
      false,
      now(),
    );
    let removed: { events: number; sessions: number; bots: number };
    try {
      removed = (await analytics("/lifecycle/delete-site", {
        teamId,
        siteId,
      })) as { events: number; sessions: number; bots: number };
    } catch (error) {
      if (previousCollectionEnabled) {
        try {
          setSiteCollectionEnabled(db, siteId, true, now());
        } catch {}
      }
      throw error;
    }

    const control = deleteSiteControl(db, siteId, now());
    return {
      siteId: control.siteId,
      teamId: control.teamId,
      domain: control.domain,
      deletedEvents: Number(removed?.events ?? 0),
      deletedSessions: Number(removed?.sessions ?? 0),
      deletedBots: Number(removed?.bots ?? 0),
    };
  }

  return {
    /**
     * Permanently deletes a site and all of its analytics & control-plane data.
     * Requires team `owner` or `admin` and exact domain confirmation.
     */
    async deleteSite(
      userId: string,
      siteId: string,
      confirmDomain: unknown,
    ): Promise<SiteDeleteResult> {
      const site = db.site(userId, siteId);
      db.requireTeamAdmin(userId, site.teamId);
      if (
        typeof confirmDomain !== "string" ||
        confirmDomain.trim().toLowerCase() !== site.domain.toLowerCase()
      ) {
        throw new HttpError(400, "Confirmation domain does not match this site");
      }
      return deleteSiteInternal(site.id, site.teamId);
    },

    /**
     * Helper for the scoped Sites API (`DELETE /v1/sites/:site_id`).
     * Verifies site ownership within `teamId` before purging analytics and control DB.
     */
    async deleteSiteByApi(
      siteId: string,
      teamId: string,
    ): Promise<SiteDeleteResult> {
      const site = db.sqlite
        .query<{ id: string; teamId: string }, [string, string]>(
          "SELECT id, team_id teamId FROM sites WHERE id = ? AND team_id = ?",
        )
        .get(siteId, teamId);
      if (!site) throw new HttpError(404, "Site not found");
      return deleteSiteInternal(site.id, site.teamId);
    },

    getRetention(userId: string, siteId: string): SiteRetentionPolicy {
      const site = db.site(userId, siteId);
      return getSiteRetentionDays(db, site.id);
    },

    updateRetention(
      userId: string,
      siteId: string,
      retentionDays: unknown,
    ): SiteRetentionPolicy {
      const site = db.site(userId, siteId);
      db.requireTeamAdmin(userId, site.teamId);
      return setSiteRetentionDays(db, site.id, retentionDays, now());
    },

    async runRetentionNow(
      userId: string,
      siteId: string,
    ): Promise<SitePurgeResult> {
      const site = db.site(userId, siteId);
      db.requireTeamAdmin(userId, site.teamId);
      const policy = getSiteRetentionDays(db, site.id);
      if (policy.retentionDays === null) {
        throw new HttpError(
          400,
          "Configure a retention period before cleaning up expired data",
        );
      }
      return (await analytics("/lifecycle/prune-retention", {
        teamId: site.teamId,
        siteId: site.id,
        retentionDays: policy.retentionDays,
        now: now(),
      })) as SitePurgeResult;
    },

    /**
     * Runs the scheduled retention sweep across all sites with configured
     * retention policies. Guards against concurrent overlapping runs and runs
     * at most once per `sweepIntervalMs` (default 24h) unless `force` is true.
     */
    async runScheduledRetentionSweep(
      options: { force?: boolean } = {},
    ): Promise<RetentionSweepResult> {
      if (sweeping) {
        return {
          skipped: true,
          reason: "already_running",
          swept: 0,
          failed: 0,
          results: [],
        };
      }
      const startedAt = now();
      if (
        !options.force &&
        lastSweepAt !== null &&
        startedAt - lastSweepAt < sweepIntervalMs
      ) {
        return {
          skipped: true,
          reason: "interval_not_elapsed",
          swept: 0,
          failed: 0,
          results: [],
        };
      }

      sweeping = true;
      const results: SitePurgeResult[] = [];
      let failed = 0;
      try {
        const sites = listSitesWithRetention(db);
        for (const entry of sites) {
          try {
            const res = (await analytics("/lifecycle/prune-retention", {
              teamId: entry.teamId,
              siteId: entry.siteId,
              retentionDays: entry.retentionDays,
              now: startedAt,
            })) as SitePurgeResult;
            results.push(res);
          } catch {
            failed++;
          }
        }
        if (!(sites.length > 0 && failed === sites.length)) {
          lastSweepAt = now();
        }
        return {
          skipped: false,
          swept: results.length,
          failed,
          results,
        };
      } finally {
        sweeping = false;
      }
    },

    async exportSiteZip(
      userId: string,
      siteId: string,
      range?: { start?: unknown; end?: unknown },
    ): Promise<ZipExportDownload> {
      const site = db.site(userId, siteId);
      const { start, end } = parseExportRange(range, now());
      const exported = (await analytics(
        "/lifecycle/export-plausible",
        {
          teamId: site.teamId,
          siteId: site.id,
          start,
          end,
          timezone: site.timezone,
        },
        { maxBytes: MAX_EXPORT_BYTES },
      )) as SitePlausibleExportResult;

      const bytes = buildZipArchive(
        exported.files.map((file) => ({
          name: file.filename,
          data: file.csv,
        })),
        new Date(now()),
      );

      return {
        filename: `${safeFileSegment(site.domain)}-plausible-export-${exported.startDate}_${exported.endDate}.zip`,
        contentType: "application/zip",
        bytes,
        files: exported.files.length,
        startDate: exported.startDate,
        endDate: exported.endDate,
      };
    },

    async exportRawEvents(
      userId: string,
      siteId: string,
      range: { start?: unknown; end?: unknown; limit?: unknown },
      format: unknown,
    ): Promise<TextExportDownload> {
      const site = db.site(userId, siteId);
      const { start, end } = parseExportRange(range, now());
      const normalized = normalizeRawFormat(format);
      let limit = DEFAULT_RAW_LIMIT;
      if (range.limit !== undefined && range.limit !== null && range.limit !== "") {
        const parsed = typeof range.limit === "number" ? range.limit : Number(range.limit);
        if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_RAW_LIMIT) {
          throw new HttpError(
            400,
            `limit must be an integer between 1 and ${MAX_RAW_LIMIT}`,
          );
        }
        limit = parsed;
      }

      const hiddenProperties = db.sqlite
        ? sitePreferences(db, site.id).hiddenProperties
        : [];
      const exported = (await analytics(
        "/lifecycle/export-events",
        {
          teamId: site.teamId,
          siteId: site.id,
          start,
          end,
          format: normalized,
          limit,
          hiddenProperties,
        },
        { maxBytes: MAX_EXPORT_BYTES },
      )) as SiteRawEventsExportResult;

      const dateTag = `${new Date(start).toISOString().slice(0, 10)}_${new Date(end - 1).toISOString().slice(0, 10)}`;
      const isCsv = normalized === "csv";
      return {
        filename: `${safeFileSegment(site.domain)}-events-${dateTag}.${isCsv ? "csv" : "ndjson"}`,
        contentType: isCsv
          ? "text/csv; charset=utf-8"
          : "application/x-ndjson; charset=utf-8",
        content: isCsv ? "\ufeff" + exported.content : exported.content,
        rows: exported.rows,
        truncated: exported.truncated,
      };
    },

    async exportFullBreakdown(
      userId: string,
      siteId: string,
      body: unknown,
    ): Promise<TextExportDownload> {
      const site = db.site(userId, siteId);
      const input = object(body);
      const dimension = validDimension(input.dimension);
      if (dimension === "goal") {
        throw new HttpError(400, "Goals are filters, not a breakdown dimension");
      }

      const filters = expandSegmentFilters(input.filters, (id) =>
        segmentFilters(db, userId, site.id, id),
      );
      const prefs = db.sqlite ? sitePreferences(db, site.id) : undefined;
      const scope = validateReport({
        ...input,
        filters,
        goalDefinitions: undefined,
        reportingCurrency: prefs?.reportingCurrency,
        exchangeRates: prefs?.exchangeRates,
        teamId: site.teamId,
        siteId: site.id,
        timezone: site.timezone,
      });

      if (scope.filters?.some((f) => f.dimension === "goal")) {
        scope.goalDefinitions = siteGoals(db, site.id);
        if (
          scope.filters.some(
            (f) =>
              f.dimension === "goal" &&
              f.values.some(
                (id) => !scope.goalDefinitions!.some((g) => g.id === id),
              ),
          )
        ) {
          throw new HttpError(404, "Goal in filter was deleted or not found");
        }
      }

      const search = input.search ?? "";
      if (typeof search !== "string" || search.length > 2000) {
        throw new HttpError(400, "Invalid search");
      }
      const limit = input.limit ?? DEFAULT_BREAKDOWN_LIMIT;
      if (
        !Number.isInteger(limit) ||
        (limit as number) < 1 ||
        (limit as number) > MAX_BREAKDOWN_LIMIT
      ) {
        throw new HttpError(
          400,
          `limit must be an integer between 1 and ${MAX_BREAKDOWN_LIMIT}`,
        );
      }
      const order = validBreakdownOrder(dimension, input);

      const exported = (await analytics(
        "/lifecycle/export-breakdown",
        {
          ...scope,
          dimension,
          search,
          limit,
          sort: order.sort,
          direction: order.direction,
        },
        { maxBytes: MAX_EXPORT_BYTES },
      )) as SiteFullBreakdownExportResult;

      return {
        filename: `${safeFileSegment(site.domain)}-${safeFileSegment(dimension)}.csv`,
        contentType: "text/csv; charset=utf-8",
        content: "\ufeff" + exported.csv,
        rows: exported.rows,
        truncated: exported.truncated,
      };
    },
  };
}
