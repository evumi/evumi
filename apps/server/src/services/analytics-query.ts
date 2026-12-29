import { siteGoals, sitePreferences, type ControlDatabase } from "@evumi/db";
import {
  HttpError,
  object,
  statsMetrics,
  statsDimensions,
  statsRange,
  statsDate,
  statsDayStart,
  shiftStatsDate,
  validStatsQuery,
  type StatsResult,
  type StatsMetric,
} from "@evumi/shared";
import type { AnalyticsClient } from "./analytics";
import { requireReportRange } from "./mcp-query";
import { expandStatsSegments } from "./segments";

export const queryLimits = {
  defaultRows: 100,
  maxRows: 1000,
  maxDimensions: 9,
  maxRangeDays: 366,
  maxResponseBytes: 1024 * 1024,
  timeoutMs: 20000,
  perSiteConcurrency: 2,
  totalConcurrency: 8,
};
const running = new Map<string, number>();
let totalRunning = 0;

/** Stats timestamps have inclusive ends. All internal/MCP ranges are half-open. */
export const statsTimestamps = ({
  start,
  end,
}: {
  start: number;
  end: number;
}): [string, string] => [
  new Date(start).toISOString(),
  new Date(end - 1).toISOString(),
];

export function previousAnalyticsRange(
  current: { start: number; end: number },
  timezone: string,
) {
  const first = statsDate(current.start, timezone),
    last = statsDate(current.end - 1, timezone);
  if (current.start !== statsDayStart(first, timezone)) {
    const duration = current.end - current.start;
    return { start: current.start - duration, end: current.start };
  }
  const days =
    Math.round((Date.parse(last) - Date.parse(first)) / 86400000) + 1;
  const start = statsDayStart(shiftStatsDate(first, -days), timezone);
  const lastStart = statsDayStart(last, timezone),
    previousLast = shiftStatsDate(last, -days);
  const previousLastStart = statsDayStart(previousLast, timezone);
  // Completed days remain calendar days across DST. Partial days compare equal elapsed time.
  const previousEnd = statsDayStart(shiftStatsDate(previousLast, 1), timezone);
  const end =
    current.end === statsDayStart(shiftStatsDate(last, 1), timezone)
      ? previousEnd
      : Math.min(previousLastStart + current.end - lastStart, previousEnd);
  return { start, end };
}

function isRevenueMetricValue(
  value: unknown,
): value is { value: number; currency: string } {
  return (
    !!value &&
    typeof value === "object" &&
    typeof (value as { value?: unknown }).value === "number" &&
    Number.isFinite((value as { value: number }).value) &&
    typeof (value as { currency?: unknown }).currency === "string"
  );
}

export function metricDelta(
  metric: StatsMetric,
  current: unknown,
  previous: unknown,
) {
  if (isRevenueMetricValue(current) && isRevenueMetricValue(previous)) {
    if (current.currency !== previous.currency) {
      return {
        absolute: null,
        change: null,
        unit: "percent",
        reason: "currency_mismatch",
      };
    }
    const absolute = Math.round((current.value - previous.value) * 100) / 100;
    return {
      absolute,
      change:
        previous.value === 0
          ? null
          : (absolute / Math.abs(previous.value)) * 100,
      unit: "percent",
      currency: current.currency,
      ...(previous.value === 0 ? { reason: "zero_baseline" } : {}),
    };
  }
  if (typeof current !== "number" || typeof previous !== "number")
    return {
      absolute: null,
      change: null,
      unit: metric === "bounce_rate" ? "percentage_points" : "percent",
      reason: "unavailable_metric",
    };
  const absolute = current - previous;
  return {
    absolute,
    change:
      metric === "bounce_rate"
        ? absolute
        : previous === 0
          ? null
          : (absolute / Math.abs(previous)) * 100,
    unit: metric === "bounce_rate" ? "percentage_points" : "percent",
    ...(previous === 0 && metric !== "bounce_rate"
      ? { reason: "zero_baseline" }
      : {}),
  };
}

export class AnalyticsQueryService {
  constructor(
    private db: ControlDatabase,
    private analytics: AnalyticsClient,
  ) {}
  capabilities(userId: string, siteId: string) {
    const site = this.db.site(userId, siteId);
    return {
      siteId,
      timezone: site.timezone,
      metrics: statsMetrics,
      dimensions: [...statsDimensions, "event:props:<key>"],
      operators: [
        "is",
        "is_not",
        "contains",
        "contains_not",
        "matches",
        "matches_not",
        "and",
        "or",
        "not",
        "has_done",
        "has_not_done",
      ],
      limits: queryLimits,
      units: {
        bounce_rate: "percent",
        conversion_rate: "percent",
        group_conversion_rate: "percent",
        percentage: "percent",
        scroll_depth: "percent",
        visit_duration: "seconds",
        time_on_page: "seconds",
        total_revenue: "currency",
        average_revenue: "currency",
      },
      constraints: [
        "Session metrics cannot be grouped by event dimensions other than page and page hostname.",
        "Page metrics require event:page.",
        "Conversion metrics require event:goal; goal filters must use AND.",
        "Revenue availability and currency remain explicit in metric results; never combine currencies.",
        "Unique visitors cannot be summed as deduplicated people.",
        "Imported aggregates cannot supply sessions, journeys, funnels or realtime.",
        "Comparisons match dimension tuples, not row positions; missing rows have unavailable deltas.",
      ],
      segments: {
        filter: '["is","segment",[segmentId]] at the top level of filters; ANDs the saved segment\'s filters with the others',
        visibility: "Site segments and your own personal segments. List them with list_segments.",
      },
      sources: ["native", "compatible_imports"],
      countryCodes: "ISO alpha-2",
      seo: {
        tool: "get_seo_status",
        timezone: "America/Los_Angeles",
        countryCodes: "ISO alpha-3",
        availability: "requires_connected_property",
      },
    };
  }
  private async withConcurrencySlot<T>(
    siteId: string,
    signal: AbortSignal | undefined,
    run: () => Promise<T>,
  ): Promise<T> {
    const active = running.get(siteId) || 0;
    if (
      active >= queryLimits.perSiteConcurrency ||
      totalRunning >= queryLimits.totalConcurrency
    )
      throw new HttpError(429, "Analytics query budget is busy; retry later");
    if (signal?.aborted) throw new HttpError(408, "Query cancelled");
    running.set(siteId, active + 1);
    totalRunning++;
    try {
      return await run();
    } finally {
      const count = (running.get(siteId) || 1) - 1;
      count ? running.set(siteId, count) : running.delete(siteId);
      totalRunning--;
    }
  }
  private async executeQuery(
    site: ReturnType<ControlDatabase["site"]>,
    raw: Record<string, unknown>,
    signal?: AbortSignal,
  ) {
    const paging = raw.pagination === undefined ? {} : object(raw.pagination);
    const query = validStatsQuery({
      ...raw,
      site_id: site.id,
      pagination: { limit: 100, ...paging },
      include: { ...object(raw.include ?? {}), total_rows: true },
    });
    if (query.pagination.limit > queryLimits.maxRows)
      throw new HttpError(
        400,
        "MCP queries support at most 1000 rows per page",
      );
    const observedAt = Date.now(),
      range = statsRange(query.date_range, site.timezone, observedAt);
    requireReportRange(range);
    query.date_range = statsTimestamps(range);
    const prefs = this.db.sqlite ? sitePreferences(this.db, site.id) : undefined;
    const result = (await this.analytics(
      "/stats/query",
      {
        teamId: site.teamId,
        siteId: site.id,
        timezone: site.timezone,
        query,
        goals: siteGoals(this.db, site.id),
        ...(prefs?.reportingCurrency
          ? { reportingCurrency: prefs.reportingCurrency }
          : {}),
        ...(prefs?.exchangeRates ? { exchangeRates: prefs.exchangeRates } : {}),
      },
      { signal, maxBytes: queryLimits.maxResponseBytes },
    )) as StatsResult;
    const total =
      typeof result.meta.total_rows === "number"
        ? result.meta.total_rows
        : null;
    const more =
      total === null
        ? result.results.length === query.pagination.limit
        : query.pagination.offset + result.results.length < total;
    return {
      ...result,
      meta: {
        ...result.meta,
        ...range,
        timezone: site.timezone,
        observedAt,
        source: query.include.imports
          ? "native_and_compatible_imports"
          : "native",
        unavailableMetrics: query.metrics.filter((_, i) =>
          result.results.some((row) => row.metrics[i] === null),
        ),
        pagination: {
          ...query.pagination,
          total,
          nextOffset: more
            ? query.pagination.offset + result.results.length
            : null,
        },
      },
    };
  }
  async query(
    userId: string,
    siteId: string,
    input: unknown,
    signal?: AbortSignal,
  ) {
    const site = this.db.site(userId, siteId),
      raw = expandStatsSegments(this.db, userId, site, object(input));
    const paging = raw.pagination === undefined ? {} : object(raw.pagination);
    const query = validStatsQuery({
      ...raw,
      site_id: site.id,
      pagination: { limit: 100, ...paging },
      include: { ...object(raw.include ?? {}), total_rows: true },
    });
    if (query.pagination.limit > queryLimits.maxRows)
      throw new HttpError(
        400,
        "MCP queries support at most 1000 rows per page",
      );
    requireReportRange(statsRange(query.date_range, site.timezone, Date.now()));
    return this.withConcurrencySlot(site.id, signal, () =>
      this.executeQuery(site, raw, signal),
    );
  }
  async compare(
    userId: string,
    siteId: string,
    input: unknown,
    comparison?: [string, string],
    signal?: AbortSignal,
  ) {
    const site = this.db.site(userId, siteId),
      raw = expandStatsSegments(this.db, userId, site, object(input));
    const checked = validStatsQuery({ ...raw, site_id: siteId });
    if (checked.dimensions.some((d) => d.startsWith("time")))
      throw new HttpError(
        400,
        "Compare dimension totals without time dimensions; query each time series separately",
      );
    const now = Date.now(),
      resolved = statsRange(checked.date_range, site.timezone, now);
    const currentRange = {
      start: resolved.start,
      end: Math.min(resolved.end, now + 1),
    };
    requireReportRange(currentRange);
    const previousRange = comparison
      ? statsRange(comparison, site.timezone, now)
      : previousAnalyticsRange(currentRange, site.timezone);
    requireReportRange(previousRange);
    // Fetch complete bounded groups one after the other under ONE site concurrency slot: the slot
    // then stands for one analytics request, and a failed first range never starts the second.
    const dimensions = checked.dimensions;
    const all = { ...raw, pagination: { limit: 1000, offset: 0 } };
    const [current, previous] = await this.withConcurrencySlot(
      site.id,
      signal,
      async () => {
        const current = await this.executeQuery(
          site,
          { ...all, date_range: statsTimestamps(currentRange) },
          signal,
        );
        if (signal?.aborted) throw new HttpError(408, "Query cancelled");
        const previous = await this.executeQuery(
          site,
          { ...all, date_range: statsTimestamps(previousRange) },
          signal,
        );
        return [current, previous] as const;
      },
    );
    if (
      current.meta.pagination.nextOffset !== null ||
      previous.meta.pagination.nextOffset !== null
    )
      throw new HttpError(
        400,
        "Comparison exceeds 1000 groups; narrow the filters or dimensions",
      );
    const before = new Map(
      previous.results.map((row) => [JSON.stringify(row.dimensions), row]),
    );
    const results = current.results.map((row) => {
      const match = before.get(JSON.stringify(row.dimensions));
      before.delete(JSON.stringify(row.dimensions));
      return {
        ...row,
        previous: match?.metrics ?? null,
        deltas: checked.metrics.map((m, i) =>
          metricDelta(m, row.metrics[i], match?.metrics[i]),
        ),
      };
    });
    for (const row of before.values())
      results.push({
        dimensions: row.dimensions,
        metrics: checked.metrics.map(() => null),
        previous: row.metrics,
        deltas: checked.metrics.map((m, i) =>
          metricDelta(m, null, row.metrics[i]),
        ),
      });
    // Current ordering follows Stats; baseline-only groups follow in baseline order. Explicitly disclose it.
    const offset = checked.pagination.offset,
      limit = Math.min(
        (object(raw.pagination ?? {}).limit as number) || 100,
        1000,
      );
    return {
      results: results.slice(offset, offset + limit),
      metrics: checked.metrics,
      dimensions,
      current: current.meta,
      comparison: previous.meta,
      meta: {
        totalRows: results.length,
        nextOffset: offset + limit < results.length ? offset + limit : null,
        unmatchedRows: "null_not_zero",
        ordering: "current_query_then_comparison_only",
      },
    };
  }
}
