import type { ControlDatabase } from "@evumi/db";
import {
  HttpError,
  object,
  validTimezone,
  type OverviewCard,
  type Site,
  type SiteSummary,
} from "@evumi/shared";
import type { AnalyticsClient, AnalyticsTiming } from "./analytics";

export const MAX_BATCH_SITES = 50;
export const ROLLUP_CONCURRENCY = 4;

export type RollupInterval = "minute" | "hour" | "day" | "month";

export type RollupSeriesPoint = {
  date: string;
  visitors: number | null;
  pageviews: number | null;
  visits: number | null;
  viewsPerVisit: number | null;
  bounceRate: number | null;
  visitDuration: number | null;
};

export type RollupSiteRow = {
  siteId: string;
  domain: string;
  name: string;
  timezone: string;
  visitors: number | null;
  visits: number | null;
  pageviews: number | null;
  viewsPerVisit: number | null;
  bounceRate: number | null;
  visitDuration: number | null;
  error?: string;
};

export type TeamRollupResult = {
  teamId: string;
  start: number;
  end: number;
  interval: RollupInterval;
  timezone: string;
  siteCount: number;
  /** Per-site unique visitors are summed; they are NOT deduplicated across domains. */
  visitorsDeduplicated: false;
  summedVisitors: number | null;
  visits: number | null;
  pageviews: number | null;
  events: number | null;
  viewsPerVisit: number | null;
  bounceRate: number | null;
  visitDuration: number | null;
  firstEvent: number | null;
  series: RollupSeriesPoint[];
  sites: RollupSiteRow[];
  partial?: boolean;
};

function validSiteIds(raw: unknown, required: boolean): string[] | undefined {
  if (raw === undefined) {
    if (required) throw new HttpError(400, "siteIds must be an array");
    return undefined;
  }
  if (!Array.isArray(raw) || raw.length > MAX_BATCH_SITES)
    throw new HttpError(
      400,
      `siteIds must be an array of at most ${MAX_BATCH_SITES} site IDs`,
    );
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || !item.trim() || item.length > 200)
      throw new HttpError(400, "Invalid siteId");
    const id = item.trim();
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

function validRollupRequest(raw: unknown) {
  const v = object(raw);
  const start = Number(v.start);
  const end = Number(v.end);
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    end <= start ||
    end - start > 100 * 366 * 86_400_000
  ) {
    throw new HttpError(
      400,
      "Date range must be a positive interval of at most 100 years",
    );
  }
  let interval: RollupInterval;
  if (v.interval === undefined) {
    interval =
      end - start <= 2 * 86_400_000
        ? "hour"
        : end - start > 366 * 86_400_000
          ? "month"
          : "day";
  } else if (
    ["minute", "hour", "day", "month"].includes(String(v.interval))
  ) {
    interval = v.interval as RollupInterval;
  } else {
    throw new HttpError(400, "Invalid interval");
  }
  const unit =
    interval === "minute"
      ? 60_000
      : interval === "hour"
        ? 3_600_000
        : interval === "month"
          ? 28 * 86_400_000
          : 86_400_000;
  if ((end - start) / unit > 5000)
    throw new HttpError(
      422,
      "Choose a coarser chart interval for this date range",
    );
  const timezone =
    v.timezone === undefined ? "UTC" : validTimezone(v.timezone);
  if (
    v.includeImported !== undefined &&
    typeof v.includeImported !== "boolean"
  ) {
    throw new HttpError(400, "Invalid includeImported");
  }
  const siteIds = validSiteIds(v.siteIds, false);
  return {
    start,
    end,
    interval,
    timezone,
    includeImported: v.includeImported !== false,
    siteIds,
  };
}

function compareDateKeys(a: string, b: string): number {
  const aNum = /^\d+$/.test(a);
  const bNum = /^\d+$/.test(b);
  if (aNum && bNum) return Number(a) - Number(b);
  return a < b ? -1 : a > b ? 1 : 0;
}

export function aggregateOverviewCards(
  teamId: string,
  params: {
    start: number;
    end: number;
    interval: RollupInterval;
    timezone: string;
  },
  entries: { site: Site; card: OverviewCard | null; error?: string }[],
): TeamRollupResult {
  let hasVisitors = false;
  let summedVisitors = 0;
  let hasVisits = false;
  let totalVisits = 0;
  let hasPageviews = false;
  let totalPageviews = 0;
  let hasEvents = false;
  let totalEvents = 0;
  let bounceWeightedSum = 0;
  let bounceWeight = 0;
  let durationWeightedSum = 0;
  let durationWeight = 0;
  let firstEvent: number | null = null;
  let partial = false;

  type BucketAcc = {
    hasVisitors: boolean;
    visitors: number;
    hasVisits: boolean;
    visits: number;
    hasPageviews: boolean;
    pageviews: number;
    bounceWeightedSum: number;
    bounceWeight: number;
    durationWeightedSum: number;
    durationWeight: number;
  };
  const buckets = new Map<string, BucketAcc>();
  const siteRows: RollupSiteRow[] = [];

  for (const { site, card, error } of entries) {
    if (!card) {
      partial = true;
      siteRows.push({
        siteId: site.id,
        domain: site.domain,
        name: site.name || site.domain,
        timezone: site.timezone,
        visitors: null,
        visits: null,
        pageviews: null,
        viewsPerVisit: null,
        bounceRate: null,
        visitDuration: null,
        error: error || "Query failed",
      });
      continue;
    }

    if (typeof card.firstEvent === "number" && Number.isFinite(card.firstEvent)) {
      firstEvent =
        firstEvent === null ? card.firstEvent : Math.min(firstEvent, card.firstEvent);
    }
    if (card.visitors !== null) {
      hasVisitors = true;
      summedVisitors += card.visitors;
    }
    if (card.visits !== null) {
      hasVisits = true;
      totalVisits += card.visits;
    }
    if (card.pageviews !== null) {
      hasPageviews = true;
      totalPageviews += card.pageviews;
    }
    if (card.events !== null) {
      hasEvents = true;
      totalEvents += card.events;
    }
    if (card.visits !== null && card.visits > 0) {
      if (card.bounceRate !== null) {
        bounceWeightedSum += card.bounceRate * card.visits;
        bounceWeight += card.visits;
      }
      if (card.visitDuration !== null) {
        durationWeightedSum += card.visitDuration * card.visits;
        durationWeight += card.visits;
      }
    }

    const siteViewsPerVisit =
      card.visits && card.pageviews !== null
        ? card.pageviews / card.visits
        : null;

    siteRows.push({
      siteId: site.id,
      domain: site.domain,
      name: site.name || site.domain,
      timezone: site.timezone,
      visitors: card.visitors,
      visits: card.visits,
      pageviews: card.pageviews,
      viewsPerVisit: siteViewsPerVisit,
      bounceRate: card.bounceRate,
      visitDuration: card.visitDuration,
    });

    for (const point of card.series || []) {
      let acc = buckets.get(point.date);
      if (!acc) {
        acc = {
          hasVisitors: false,
          visitors: 0,
          hasVisits: false,
          visits: 0,
          hasPageviews: false,
          pageviews: 0,
          bounceWeightedSum: 0,
          bounceWeight: 0,
          durationWeightedSum: 0,
          durationWeight: 0,
        };
        buckets.set(point.date, acc);
      }
      if (point.visitors !== null) {
        acc.hasVisitors = true;
        acc.visitors += point.visitors;
      }
      if (point.visits !== null) {
        acc.hasVisits = true;
        acc.visits += point.visits;
      }
      if (point.pageviews !== null) {
        acc.hasPageviews = true;
        acc.pageviews += point.pageviews;
      }
      if (point.visits !== null && point.visits > 0) {
        if (point.bounceRate !== null) {
          acc.bounceWeightedSum += point.bounceRate * point.visits;
          acc.bounceWeight += point.visits;
        }
        if (point.visitDuration !== null) {
          acc.durationWeightedSum += point.visitDuration * point.visits;
          acc.durationWeight += point.visits;
        }
      }
    }
  }

  const series: RollupSeriesPoint[] = [...buckets.entries()]
    .sort(([a], [b]) => compareDateKeys(a, b))
    .map(([date, acc]) => {
      const visits = acc.hasVisits ? acc.visits : null;
      const pageviews = acc.hasPageviews ? acc.pageviews : null;
      return {
        date,
        visitors: acc.hasVisitors ? acc.visitors : null,
        visits,
        pageviews,
        viewsPerVisit:
          visits !== null && visits > 0 && pageviews !== null
            ? pageviews / visits
            : null,
        bounceRate:
          acc.bounceWeight > 0 ? acc.bounceWeightedSum / acc.bounceWeight : null,
        visitDuration:
          acc.durationWeight > 0
            ? acc.durationWeightedSum / acc.durationWeight
            : null,
      };
    });

  siteRows.sort((a, b) => {
    const av = a.visitors ?? -1;
    const bv = b.visitors ?? -1;
    if (bv !== av) return bv - av;
    const ap = a.pageviews ?? -1;
    const bp = b.pageviews ?? -1;
    if (bp !== ap) return bp - ap;
    return a.domain.localeCompare(b.domain);
  });

  const empty = entries.length === 0;
  const visits = empty ? 0 : hasVisits ? totalVisits : null;
  const pageviews = empty ? 0 : hasPageviews ? totalPageviews : null;

  return {
    teamId,
    start: params.start,
    end: params.end,
    interval: params.interval,
    timezone: params.timezone,
    siteCount: entries.length,
    visitorsDeduplicated: false,
    summedVisitors: empty ? 0 : hasVisitors ? summedVisitors : null,
    visits,
    pageviews,
    events: empty ? 0 : hasEvents ? totalEvents : null,
    viewsPerVisit:
      visits !== null && visits > 0 && pageviews !== null
        ? pageviews / visits
        : null,
    bounceRate: bounceWeight > 0 ? bounceWeightedSum / bounceWeight : null,
    visitDuration:
      durationWeight > 0 ? durationWeightedSum / durationWeight : null,
    firstEvent,
    series,
    sites: siteRows,
    ...(partial ? { partial: true } : {}),
  };
}

export class RollupService {
  constructor(
    private db: ControlDatabase,
    private analytics: AnalyticsClient,
  ) {}

  async batchSummaries(
    userId: string,
    teamId: string,
    body: unknown,
    signal?: AbortSignal,
    now = Date.now(),
    onTiming?: (timing: AnalyticsTiming) => void,
  ): Promise<{ summaries: Record<string, SiteSummary | null> }> {
    // Verifies team membership first (throws 404 if not a member).
    const authorizedSites = this.db.sites(userId, teamId);
    const allowed = new Map(authorizedSites.map((s) => [s.id, s]));
    const siteIds = validSiteIds(object(body).siteIds, true)!;

    const summaries: Record<string, SiteSummary | null> = {};
    const toQuery: Site[] = [];
    for (const id of siteIds) {
      const site = allowed.get(id);
      if (site) toQuery.push(site);
      else summaries[id] = null;
    }

    if (!toQuery.length) return { summaries };

    try {
      const batch = (await this.analytics(
        "/summaries",
        {
          teamId,
          siteIds: toQuery.map((s) => s.id),
          end: now,
        },
        { signal, onTiming },
      )) as Record<string, SiteSummary | null>;
      for (const site of toQuery) {
        summaries[site.id] = batch?.[site.id] ?? null;
      }
      return { summaries };
    } catch (error) {
      if (signal?.aborted) throw error;
      for (const site of toQuery) summaries[site.id] = null;
      return { summaries };
    }
  }

  async teamRollup(
    userId: string,
    teamId: string,
    body: unknown,
    signal?: AbortSignal,
    onTiming?: (timing: AnalyticsTiming) => void,
  ): Promise<TeamRollupResult> {
    const authorizedSites = this.db.sites(userId, teamId);
    const params = validRollupRequest(body);

    let selected: Site[];
    if (params.siteIds) {
      const byId = new Map(authorizedSites.map((s) => [s.id, s]));
      selected = params.siteIds.map((id) => {
        const site = byId.get(id);
        if (!site) throw new HttpError(404, "Site not found");
        return site;
      });
    } else {
      selected = authorizedSites.slice(0, MAX_BATCH_SITES);
    }

    if (!selected.length) {
      return aggregateOverviewCards(teamId, params, []);
    }

    let cards: Record<string, OverviewCard | null> = {};
    let errors: Record<string, string> = {};
    try {
      const response = (await this.analytics(
        "/team-rollup",
        {
          teamId,
          siteIds: selected.map((s) => s.id),
          start: params.start,
          end: params.end,
          interval: params.interval,
          timezone: params.timezone,
          includeImported: params.includeImported,
        },
        { signal, onTiming },
      )) as
        | { cards?: Record<string, OverviewCard | null>; errors?: Record<string, string> }
        | Record<string, OverviewCard | null>;
      if (
        response &&
        typeof response === "object" &&
        "cards" in response &&
        response.cards &&
        typeof response.cards === "object" &&
        !("visitors" in response.cards)
      ) {
        cards = response.cards as Record<string, OverviewCard | null>;
        errors = (response.errors as Record<string, string> | undefined) ?? {};
      } else {
        cards = (response as Record<string, OverviewCard | null>) ?? {};
      }
    } catch (error) {
      if (signal?.aborted) throw error;
      if (error instanceof HttpError && error.status >= 400 && error.status < 500) {
        throw error;
      }
      throw new HttpError(
        502,
        error instanceof Error ? error.message : "Failed to load team rollup",
      );
    }

    const entries = selected.map((site) => {
      const card = cards?.[site.id] ?? null;
      return card
        ? { site, card }
        : { site, card: null, error: errors[site.id] || "Query failed" };
    });

    if (entries.every((e) => e.card === null)) {
      throw new HttpError(502, entries[0]?.error || "Failed to load team rollup");
    }

    return aggregateOverviewCards(teamId, params, entries);
  }
}
