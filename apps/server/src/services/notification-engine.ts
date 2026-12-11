import {
  HttpError,
  anomalyWindow,
  formatCurrencyAmount,
  object,
  string,
  statsDate,
  statsDayStart,
  shiftStatsDate,
  notificationDefaults,
  type NotificationMessage,
  type NotificationRule,
  type NotificationRuleConfig,
  type StatsFilter,
  type StatsMetric,
} from "@evumi/shared";
import type { AnalyticsClient } from "./analytics";
import {
  AnalyticsQueryService,
  metricDelta,
  statsTimestamps,
} from "./analytics-query";
import { NotificationService } from "./notifications";
import {
  anomalySentence,
  evaluateSiteAnomaly,
  type SiteAnomaly,
} from "./notification-anomaly";
import { scheduledActor, type NotificationActor } from "./notification-access";
import {
  nextNotificationOccurrence,
  notificationWindow,
} from "./notification-schedule";
import {
  sendNotification,
  type NotificationTransport,
  type ProviderOutcome,
} from "./notification-providers";
import { renderNotificationEmail } from "./notification-email";
import {
  authEmailConfig,
  resendNotificationSender,
  type NotificationEmailSender,
} from "@evumi/auth/server";
import type { GoogleIntegration } from "./google";
import type { IngestQueue, NotificationQueue } from "@evumi/queue";
import { siteGoals, emailLimitSettings, checkEmailQuota, consumeEmailQuota } from "@evumi/db";

export type NotificationEngineOptions = {
  appUrl: string;
  analytics: AnalyticsClient;
  queue: Pick<IngestQueue, "teamStatus">;
  google: Pick<GoogleIntegration, "report" | "reportStatus">;
  transport?: NotificationTransport;
  /** Email destinations. Defaults to the deployment's Resend configuration; null disables. */
  email?: NotificationEmailSender | null;
  now?: () => number;
};
type AlertBaseline = {
  visitors: number;
  metric: number | null;
  observedAt: number;
};

export function isSummaryRuleKind(kind: NotificationRuleConfig["kind"]): boolean {
  return kind === "daily" || kind === "weekly" || kind === "monthly";
}

function occurrenceMaxAgeMs(config: NotificationRuleConfig): number | null {
  if (isSummaryRuleKind(config.kind)) return 86400000;
  if (config.kind === "anomaly")
    return config.anomalyGranularity === "hour" ? 3600000 : 86400000;
  return null;
}

function previousCalendarMonth(year: number, month: number): [number, number] {
  return month === 1 ? [year - 1, 12] : [year, month - 1];
}

function monthStartDate(year: number, month: number): string {
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-01`;
}

/**
 * Resolve the next scheduled occurrence for daily, weekly, monthly, or alert rules.
 * Monthly runs on dayOfMonth (1–28, default 1) at (hour, minute) in config.timezone,
 * applying the same DST gap (move forward) and fold (first occurrence) semantics.
 */
export function nextScheduleOccurrence(
  config: NotificationRuleConfig,
  after: number,
): number {
  if (config.kind !== "monthly") return nextNotificationOccurrence(config, after);
  const day = Math.min(28, Math.max(1, config.dayOfMonth ?? 1));
  const date = statsDate(after, config.timezone);
  const baseYear = Number(date.slice(0, 4));
  const baseMonth = Number(date.slice(5, 7));
  const format = new Intl.DateTimeFormat("en-GB", {
    timeZone: config.timezone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  for (let offset = 0; offset < 3; offset++) {
    const total = baseYear * 12 + (baseMonth - 1) + offset;
    const year = Math.floor(total / 12);
    const month = (total % 12) + 1;
    const target = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    const start = statsDayStart(target, config.timezone);
    const end = statsDayStart(shiftStatsDate(target, 1), config.timezone);
    const minute = config.hour * 60 + config.minute;
    let resolved: number | null = null;
    for (let at = start; at < end; at += 60000) {
      const parts = format.formatToParts(at);
      const wall =
        Number(parts.find((p) => p.type === "hour")!.value) * 60 +
        Number(parts.find((p) => p.type === "minute")!.value);
      if (wall >= minute) {
        resolved = at;
        break;
      }
    }
    // If a DST spring-forward skips the 23:xx hour into the next day, advance to `end`
    // (first instant after the gap) instead of skipping the entire month.
    if (resolved === null) resolved = end;
    if (resolved > after) return resolved;
  }
  throw new Error("Unable to resolve monthly notification schedule");
}

/**
 * Resolve the reporting window [start, end) in the site's timezone.
 * Monthly rules determine the target calendar month from `config.timezone` (the rule's
 * schedule timezone) and map that month's boundaries in the site's timezone so
 * cross-timezone rules never duplicate or skip a month.
 */
export function scheduleWindow(
  config: NotificationRuleConfig,
  timezone: string,
  at: number,
): { start: number; end: number } {
  if (config.kind !== "monthly") return notificationWindow(config, timezone, at);
  const date = statsDate(at, config.timezone);
  const year = Number(date.slice(0, 4));
  const month = Number(date.slice(5, 7));
  const [prevYear, prevMonth] = previousCalendarMonth(year, month);
  return {
    start: statsDayStart(monthStartDate(prevYear, prevMonth), timezone),
    end: statsDayStart(monthStartDate(year, month), timezone),
  };
}

/** Full calendar month immediately preceding the monthly report's reporting month. */
export function monthlyComparisonWindow(
  timezone: string,
  at: number,
  scheduleTimezone = timezone,
): { start: number; end: number } {
  const date = statsDate(at, scheduleTimezone);
  const year = Number(date.slice(0, 4));
  const month = Number(date.slice(5, 7));
  const [prevYear, prevMonth] = previousCalendarMonth(year, month);
  const [prevPrevYear, prevPrevMonth] = previousCalendarMonth(prevYear, prevMonth);
  return {
    start: statsDayStart(monthStartDate(prevPrevYear, prevPrevMonth), timezone),
    end: statsDayStart(monthStartDate(prevYear, prevMonth), timezone),
  };
}
function setting(name: string, fallback: number, min: number, max: number) {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(value) || value < min || value > max)
    throw new Error(`Invalid ${name}`);
  return value;
}
export class NotificationEngine {
  private queries: AnalyticsQueryService;
  private now: () => number;
  private email: NotificationEmailSender | null;
  private dispatching = false;
  private scheduling = false;
  private cleanupAt = 0;
  private limits = {
    team: setting("NOTIFICATIONS_TEAM_PER_MINUTE", 30, 1, 1000),
    channel: setting("NOTIFICATIONS_CHANNEL_PER_MINUTE", 10, 1, 1000),
    test: setting("NOTIFICATIONS_TESTS_PER_FIVE_MINUTES", 3, 1, 100),
    attempts: setting("NOTIFICATIONS_MAX_ATTEMPTS", 6, 1, 10),
  };
  constructor(
    readonly service: NotificationService,
    private options: NotificationEngineOptions,
  ) {
    this.queries = new AnalyticsQueryService(service.db, options.analytics);
    this.now = options.now ?? Date.now;
    const mail = authEmailConfig();
    this.email =
      options.email !== undefined
        ? options.email
        : mail
          ? resendNotificationSender(mail)
          : null;
  }
  private get db() {
    return this.service.db;
  }
  private requireOwnership(id: string) {
    if (
      this.db.sqlite
        .query(
          "SELECT 1 FROM notification_revoked_ownership WHERE resource_id=?",
        )
        .get(id)
    )
      throw new HttpError(
        403,
        "Notification authorization was revoked; explicit ownership takeover is required",
      );
  }
  private async readiness(teamId: string) {
    const status = await this.options.queue.teamStatus(teamId);
    // This proves that acknowledged intake has drained at this observation, not that browsers sent every event.
    const lanes = [status.legacy, ...status.partitions];
    const ready = lanes.every(
      (p) =>
        p &&
        !p.pending &&
        !p.wait &&
        !p.active &&
        !p.delayed &&
        !p.failed &&
        !p.paused &&
        p.headState !== "missing",
    );
    return {
      ready,
      observedAt: this.now(),
      partitions: lanes.map((p, i) => ({
        partition: i === 0 ? "legacy" : i - 1,
        pending: p.pending,
        progress: p.processingProgress,
      })),
      scope: "acknowledged_server_intake",
      clientCollectionCompleteness: "unknown",
    };
  }
  async buildReport(
    actor: NotificationActor,
    rule: NotificationRule,
    at = this.now(),
  ) {
    this.requireOwnership(rule.id);
    const { teamId, config } = rule;
    this.service.authorize(
      actor,
      teamId,
      ["notifications:read", "analytics:read"],
      config.siteIds,
      config.channelIds,
    );
    const before = await this.readiness(teamId);
    if (!before.ready)
      throw new HttpError(
        503,
        "Analytics intake is delayed; evaluation deferred",
      );
    const reports = [];
    for (const siteId of config.siteIds) {
      const site = this.db.site(actor.userId, siteId),
        window = scheduleWindow(config, site.timezone, at),
        filters: StatsFilter[] = [...config.filters];
      if (config.goals.length) {
        const goals = siteGoals(this.db, siteId);
        if (config.goals.some((id) => !goals.some((g) => g.id === id)))
          throw new HttpError(400, "A selected goal is unavailable");
        filters.push([
          "is",
          "event:goal",
          goals.filter((g) => config.goals.includes(g.id)).map((g) => g.name),
        ]);
      }
      if (config.kind === "anomaly") {
        // One bounded series query per site; the most recent complete window against the same slot of earlier weeks.
        const { range, anomaly } = await evaluateSiteAnomaly(
          this.queries,
          actor.userId,
          site,
          config,
          filters,
          at,
        );
        const observed = anomaly.observed,
          expected = anomaly.expected;
        reports.push({
          siteId: site.id,
          domain: site.domain,
          timezone: site.timezone,
          ...range,
          values: { [config.metric]: observed },
          comparison: {
            metrics: [config.metric],
            results: [
              {
                metrics: [observed],
                previous: [expected],
                deltas: [metricDelta(config.metric, observed, expected)],
              },
            ],
          },
          anomaly,
        } as never);
        continue;
      }
      const metrics = [
        ...new Set<StatsMetric>([...config.metrics, config.metric, "visitors"]),
      ];
      const input = {
        metrics,
        filters,
        date_range: statsTimestamps(window),
        include: { imports: false },
      };
      const comparisonRange =
        config.kind === "monthly"
          ? statsTimestamps(
              monthlyComparisonWindow(site.timezone, at, config.timezone),
            )
          : undefined;
      const comparison = await this.queries.compare(
        actor.userId,
        site.id,
        input,
        comparisonRange,
      );
      const base = comparison.results[0];
      if (
        !base ||
        (!isSummaryRuleKind(config.kind) &&
          ["visitors", config.metric].some(
            (metric) =>
              base.metrics[metrics.indexOf(metric as StatsMetric)] === null,
          ))
      )
        throw new HttpError(
          503,
          "A required report metric is unavailable; evaluation deferred",
        );
      const values = Object.fromEntries(
        metrics.map((m, i) => [m, base.metrics[i]]),
      );
      let topSources: Awaited<
          ReturnType<AnalyticsQueryService["query"]>
        > | null = null,
        topPages: Awaited<ReturnType<AnalyticsQueryService["query"]>> | null =
          null;
      if (isSummaryRuleKind(config.kind)) {
        topSources = await this.queries.query(actor.userId, site.id, {
          ...input,
          metrics: ["visitors"],
          dimensions: ["visit:source"],
          pagination: { limit: 5 },
        });
        topPages = await this.queries.query(actor.userId, site.id, {
          ...input,
          metrics: ["visitors"],
          dimensions: ["event:page"],
          pagination: { limit: 5 },
        });
      }
      let series: { label: string; visitors: number }[] | undefined;
      if (isSummaryRuleKind(config.kind)) {
        const dimension = config.kind === "daily" ? "time:hour" : "time:day";
        const trend = await this.queries.query(actor.userId, site.id, {
          ...input,
          metrics: ["visitors"],
          dimensions: [dimension],
          include: { imports: false, time_labels: true },
          order_by: [[dimension, "asc"]],
          pagination: { limit: 200 },
        });
        // Fill empty buckets from time labels; each bucket counts visitors on its own.
        const counts = new Map(
          trend.results.map((r) => [String(r.dimensions[0]), Number(r.metrics[0]) || 0]),
        );
        const labels = (trend.meta as { time_labels?: string[] }).time_labels;
        series = (labels?.length ? labels : [...counts.keys()]).map((label) => ({
          label,
          visitors: counts.get(label) ?? 0,
        }));
      }
      let seo: { date: string; timezone: string; data: any } | undefined;
      if (config.includeSeo) {
        const status = this.options.google.reportStatus(actor.userId, site.id);
        const endDate = shiftStatsDate(
          statsDate(at, "America/Los_Angeles"),
          -1,
        );
        try {
          if (!status.connected || !status.property)
            throw new Error("SEO unavailable");
          const input = {
            dimension: "query",
            type: "web",
            limit: 5,
            offset: 0,
            search: "",
            filters: [],
          };
          const available = (await this.options.google.report(
            actor.userId,
            site.id,
            { ...input, startDate: shiftStatsDate(endDate, -13), endDate },
          )) as { trend: { keys?: string[] }[] };
          const date = available.trend
            .map((r: any) => r.keys?.[0])
            .filter(
              (d: unknown) =>
                typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d),
            )
            .sort()
            .at(-1);
          if (!date) throw new Error("No final SEO date available");
          seo = {
            date,
            timezone: "America/Los_Angeles",
            data: await this.options.google.report(actor.userId, site.id, {
              ...input,
              startDate: date,
              endDate: date,
            }),
          };
        } catch {
          throw new HttpError(
            503,
            "Search Console data is unavailable; evaluation deferred",
          );
        }
      }
      reports.push({
        siteId: site.id,
        domain: site.domain,
        timezone: site.timezone,
        ...window,
        values,
        comparison,
        topSources,
        topPages,
        ...(series ? { series } : {}),
        ...(seo ? { seo } : {}),
      });
    }
    const after = await this.readiness(teamId);
    if (!after.ready)
      throw new HttpError(503, "Analytics intake changed; evaluation deferred");
    const zh = config.language === "zh";
    const labels: Record<string, string> = {
      visitors: zh ? "访客" : "Visitors",
      visits: zh ? "访问" : "Visits",
      pageviews: zh ? "页面浏览" : "Pageviews",
      bounce_rate: zh ? "跳出率" : "Bounce rate",
      visit_duration: zh ? "访问时长" : "Visit duration",
      total_revenue: zh ? "总收入" : "Total revenue",
      average_revenue: zh ? "平均收入" : "Average revenue",
    };
    const text = reports
      .map((report) => {
        const anomaly = (report as { anomaly?: SiteAnomaly }).anomaly;
        if (anomaly)
          return `${report.domain}\n${anomalySentence(config.language, config.metric, anomaly)}`;
        const lines = [
          report.domain,
          `${new Date(report.start).toISOString()} – ${new Date(report.end).toISOString()} (${report.timezone})`,
        ];
        for (const metric of config.metrics) {
          const value = report.values[metric],
            delta =
              report.comparison.results[0]?.deltas[
                report.comparison.metrics.indexOf(metric)
              ],
            unit =
              metric === "bounce_rate"
                ? "%"
                : metric === "visit_duration"
                  ? "s"
                  : "";
          const change =
            delta?.change === null || delta?.change === undefined
              ? "—"
              : `${delta.change > 0 ? "+" : ""}${delta.change.toFixed(1)}${delta.unit === "percentage_points" ? " pp" : "%"}`;
          const formattedValue =
            value === null || value === undefined
              ? "—"
              : typeof value === "object" &&
                  typeof (value as { value?: unknown }).value === "number" &&
                  Number.isFinite((value as { value: number }).value) &&
                  typeof (value as { currency?: unknown }).currency === "string"
                ? formatCurrencyAmount(
                    (value as { value: number }).value,
                    (value as { currency: string }).currency,
                    zh ? "zh-CN" : "en",
                  )
                : `${value}${unit}`;
          lines.push(
            `${labels[metric] || metric}: ${formattedValue} (${change})`,
          );
        }
        const top = (title: string, result: typeof report.topPages) => {
          if (result)
            lines.push(
              title,
              ...result.results.map(
                (r) =>
                  `${String(r.dimensions[0] || (zh ? "直接访问" : "Direct"))}: ${r.metrics[0] ?? "—"}`,
              ),
            );
        };
        top(zh ? "主要来源" : "Top sources", report.topSources);
        top(zh ? "主要页面" : "Top pages", report.topPages);
        if (report.seo)
          lines.push(
            `Search Console · ${report.seo.date} (${report.seo.timezone})`,
            `Clicks: ${report.seo.data.summary.clicks}; impressions: ${report.seo.data.summary.impressions}`,
          );
        return lines.join("\n");
      })
      .join("\n\n");
    const message: NotificationMessage = {
      schemaVersion: 1,
      title: rule.name,
      text,
      reportUrl: new URL(
        reports.length === 1
          ? `/${reports[0]!.domain}`
          : `/teams/${teamId}/settings/notifications`,
        this.options.appUrl,
      ).href,
      data: {
        sites: reports,
        kind: config.kind,
        template: config.template ?? "overview",
        language: config.language,
        metrics: config.metrics,
        filters: config.filters,
        goals: config.goals,
        deliveryTimezone: config.timezone,
        visitorAggregation: "per_site_not_deduplicated_across_sites",
        readiness: { before, after },
      },
      observedAt: at,
    };
    if (Buffer.byteLength(JSON.stringify(message)) > 60000)
      throw new HttpError(
        413,
        "Report is too large; select fewer sites or metrics",
      );
    return { message, reports, readiness: { before, after } };
  }
  private versions(rule: NotificationRule) {
    return rule.config.channelIds.map((id) => {
      const c = this.service.channel(rule.teamId, id);
      return {
        id,
        version: c.version,
        credentialVersion: this.service.credential(rule.teamId, c.credentialId)
          .version,
      };
    });
  }
  async preview(actor: NotificationActor, teamId: string, ruleId: string) {
    const rule = this.service.getRule(actor, teamId, ruleId),
      versions = this.versions(rule);
    if (rule.status === "archived")
      throw new HttpError(400, "Rule is archived");
    const { message, readiness } = await this.buildReport(actor, rule);
    this.service.authorize(
      actor,
      teamId,
      ["notifications:read", "analytics:read"],
      rule.config.siteIds,
      rule.config.channelIds,
    );
    if (
      this.service.rule(teamId, ruleId).version !== rule.version ||
      JSON.stringify(this.versions(rule)) !== JSON.stringify(versions)
    )
      throw new HttpError(409, "Configuration changed; preview again");
    const id = crypto.randomUUID(),
      now = this.now(),
      grant = this.service.authorize(
        actor,
        teamId,
        [],
        rule.config.siteIds,
        rule.config.channelIds,
      );
    this.db.sqlite
      .query("INSERT INTO notification_previews VALUES (?,?,?,?,?,?,?,?,?,?)")
      .run(
        id,
        teamId,
        ruleId,
        rule.version,
        JSON.stringify(versions),
        actor.userId,
        grant?.id ?? null,
        JSON.stringify(message),
        now,
        now + 900000,
      );
    return {
      id,
      ruleId,
      ruleVersion: rule.version,
      message,
      readiness,
      expiresAt: now + 900000,
      destinations: rule.config.channelIds.map((id) =>
        this.service.channelView(this.service.channel(teamId, id)),
      ),
      nextRunAt: nextScheduleOccurrence(rule.config, now),
    };
  }
  private createRun(
    actor: NotificationActor,
    teamId: string,
    occurrence: string,
    rule: NotificationRule | undefined,
    channelIds: string[],
    siteIds: string[],
    message: NotificationMessage,
    status: string,
    maxAge: number,
  ) {
    if (Buffer.byteLength(JSON.stringify(message)) > 60000)
      throw new HttpError(
        413,
        "Report is too large; select fewer sites or metrics",
      );
    if (rule) this.requireOwnership(rule.id);
    const grant = this.service.authorize(
      actor,
      teamId,
      [
        "notifications:send",
        ...(siteIds.length ? ["analytics:read" as const] : []),
      ],
      siteIds,
      channelIds,
    );
    const now = this.now(),
      id = crypto.randomUUID();
    const prior = this.db.sqlite
      .query<
        { id: string; status: string },
        [string, string]
      >("SELECT id,status FROM notification_runs WHERE team_id=? AND occurrence=?")
      .get(teamId, occurrence);
    if (prior)
      return {
        runId: prior.id,
        status: prior.status,
        deliveryIds: this.db.sqlite
          .query<{ id: string }, [string]>(
            "SELECT id FROM notification_deliveries WHERE run_id=?",
          )
          .all(prior.id)
          .map((r) => r.id),
      };
    this.db.sqlite
      .query("INSERT INTO notification_runs VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)")
      .run(
        id,
        teamId,
        rule?.id ?? null,
        rule?.version ?? null,
        occurrence,
        JSON.stringify(siteIds),
        actor.userId,
        grant?.id ?? null,
        status,
        null,
        JSON.stringify(message),
        now,
        now + maxAge,
      );
    const deliveryIds = [];
    for (const channelId of channelIds) {
      const channel = this.service.channel(teamId, channelId);
      if (
        channel.status === "archived" ||
        (status !== "test" && channel.status !== "active")
      )
        throw new HttpError(
          409,
          "Enable the notification channel before sending",
        );
      const deliveryId = crypto.randomUUID();
      deliveryIds.push(deliveryId);
      this.db.sqlite
        .query(
          "INSERT INTO notification_deliveries(id,team_id,run_id,channel_id,channel_version,credential_version,status,next_attempt_at,created_at,updated_at) VALUES (?,?,?,?,?,?,'queued',?,?,?)",
        )
        .run(
          deliveryId,
          teamId,
          id,
          channelId,
          channel.version,
          this.service.credential(teamId, channel.credentialId).version,
          now,
          now,
          now,
        );
    }
    this.service.audit(actor, teamId, "delivery.queued", id);
    return { runId: id, status: "queued", deliveryIds };
  }
  sendPreview(actor: NotificationActor, teamId: string, input: unknown) {
    const raw = object(input),
      id = string(raw.previewId, "previewId");
    this.service.authorize(actor, teamId, [
      "notifications:send",
      "analytics:read",
    ]);
    return this.service.idempotent(
      actor,
      teamId,
      "send",
      raw.idempotencyKey,
      raw,
      () => {
        const p = this.db.sqlite
          .query<
            any,
            [string, string]
          >("SELECT * FROM notification_previews WHERE id=? AND team_id=?")
          .get(id, teamId);
        if (!p || p.user_id !== actor.userId)
          throw new HttpError(404, "Preview not found");
        const rule = this.service.getRule(actor, teamId, p.rule_id);
        const grant = this.service.authorize(
          actor,
          teamId,
          ["notifications:send", "analytics:read"],
          rule.config.siteIds,
          rule.config.channelIds,
        );
        if ((grant?.id ?? null) !== p.grant_id)
          throw new HttpError(403, "Preview belongs to another authorization");
        if (
          p.expires_at <= this.now() ||
          p.rule_version !== rule.version ||
          p.channel_versions !== JSON.stringify(this.versions(rule)) ||
          ["paused", "archived"].includes(rule.status)
        )
          throw new HttpError(409, "Preview is stale; preview the rule again");
        return this.createRun(
          actor,
          teamId,
          `preview:${id}`,
          rule,
          rule.config.channelIds,
          rule.config.siteIds,
          JSON.parse(p.payload),
          "manual",
          86400000,
        );
      },
      (result) => {
        // The preview is ephemeral; replay is authorized from the durable run and destinations.
        const run = this.db.sqlite
          .query<
            any,
            [string, string]
          >("SELECT * FROM notification_runs WHERE id=? AND team_id=?")
          .get(result.runId, teamId);
        if (!run || run.user_id !== actor.userId)
          throw new HttpError(404, "Notification run not found");
        this.requireOwnership(run.id);
        const channels = this.db.sqlite
          .query<{ channel_id: string }, [string]>(
            "SELECT channel_id FROM notification_deliveries WHERE run_id=?",
          )
          .all(run.id)
          .map((row) => row.channel_id);
        const grant = this.service.authorize(
          actor,
          teamId,
          ["notifications:send", "analytics:read"],
          JSON.parse(run.site_ids),
          channels,
        );
        if ((grant?.id ?? null) !== run.grant_id)
          throw new HttpError(
            403,
            "Notification run belongs to another authorization",
          );
      },
    );
  }
  /** Checks every bucket first and only consumes budget when all of them allow the send. */
  private rate(
    buckets: { bucket: string; windowMs: number; limit: number }[],
    now = this.now(),
  ) {
    for (const { bucket, windowMs, limit } of buckets) {
      const window = Math.floor(now / windowMs),
        count =
          this.db.sqlite
            .query<
              { count: number },
              [string, number]
            >("SELECT count FROM notification_rate_usage WHERE bucket=? AND window=?")
            .get(bucket, window)?.count ?? 0;
      if (count >= limit) return (window + 1) * windowMs;
    }
    for (const { bucket, windowMs } of buckets)
      this.db.sqlite
        .query(
          "INSERT INTO notification_rate_usage VALUES (?,?,1) ON CONFLICT(bucket,window) DO UPDATE SET count=count+1",
        )
        .run(bucket, Math.floor(now / windowMs));
    return null;
  }
  test(actor: NotificationActor, teamId: string, input: unknown) {
    const raw = object(input),
      id = string(raw.channelId, "channelId"),
      channel = this.service.channel(teamId, id);
    this.service.authorize(
      actor,
      teamId,
      ["notifications:send"],
      channel.siteIds,
      [id],
    );
    return this.service.idempotent(
      actor,
      teamId,
      "test",
      raw.idempotencyKey,
      raw,
      () => {
        const retryAt = this.rate([
          { bucket: `test:${id}`, windowMs: 300000, limit: this.limits.test },
        ]);
        if (retryAt)
          throw new HttpError(
            429,
            `Test limit reached; retry after ${new Date(retryAt).toISOString()}`,
          );
        return this.createRun(
          actor,
          teamId,
          `test:${actor.userId}:${actor.clientId || "web"}:${raw.idempotencyKey}`,
          undefined,
          [id],
          [],
          {
            schemaVersion: 1,
            title: "Evumi test notification",
            text: "This is a requested channel test. No analytics data is included.",
            reportUrl: new URL(
              `/teams/${teamId}/settings/notifications`,
              this.options.appUrl,
            ).href,
            data: { test: true },
            observedAt: this.now(),
          },
          "test",
          3600000,
        );
      },
    );
  }
  retry(actor: NotificationActor, teamId: string, id: string, input: unknown) {
    const raw = object(input),
      delivery = this.service.delivery(actor, teamId, id),
      run = this.db.sqlite
        .query<any, [string]>("SELECT * FROM notification_runs WHERE id=?")
        .get(delivery.runId);
    this.service.authorize(
      actor,
      teamId,
      [
        "notifications:send",
        ...(delivery.siteIds.length ? ["analytics:read" as const] : []),
      ],
      delivery.siteIds,
      [delivery.channelId],
    );
    // State checks run inside the mutation so a replayed key returns its stored result.
    return this.service.idempotent(
      actor,
      teamId,
      "retry",
      raw.idempotencyKey,
      { ...raw, id },
      () => {
        if (
          !["failed", "ambiguous"].includes(delivery.status) ||
          run.expires_at <= this.now() ||
          delivery.attempts >= this.limits.attempts
        )
          throw new HttpError(
            409,
            "Delivery cannot be retried; generate a fresh report",
          );
        if (delivery.status === "ambiguous" && raw.acceptDuplicateRisk !== true)
          throw new HttpError(
            400,
            "Receipt is uncertain; set acceptDuplicateRisk to true to retry explicitly",
          );
        const changed = this.db.sqlite
          .query(
            "UPDATE notification_deliveries SET status='queued',next_attempt_at=?,updated_at=? WHERE id=? AND status IN ('failed','ambiguous')",
          )
          .run(this.now(), this.now(), id);
        if (!changed.changes)
          throw new HttpError(
            409,
            "Delivery cannot be retried; generate a fresh report",
          );
        this.service.audit(actor, teamId, "delivery.retried", id);
        return { id, status: "queued" };
      },
    );
  }
  /**
   * A queued delivery is sent for the run it belongs to, long after the request that created
   * it. Nobody signs in here, so the team's two-factor requirement is not applied; the run's
   * author must still hold the role and the grant (see asMachine).
   */
  async deliver(id: string) {
    return this.db.asMachine(() => this.deliverQueued(id));
  }
  private async deliverQueued(id: string) {
    const now = this.now();
    const claimed = this.db.sqlite
      .query<
        any,
        [number, number, string, number]
      >("UPDATE notification_deliveries SET status='sending',lease_until=?,updated_at=? WHERE id=? AND status IN ('queued','retrying') AND next_attempt_at<=? RETURNING *")
      .get(now + 60000, now, id, now);
    if (!claimed) return;
    const finish = (
      status: string,
      code: string | null,
      receipt: unknown = null,
      next = now,
    ) =>
      this.db.sqlite
        .query(
          "UPDATE notification_deliveries SET status=?,error_code=?,receipt=?,next_attempt_at=?,lease_until=NULL,updated_at=? WHERE id=? AND status='sending' AND lease_until=?",
        )
        .run(
          status,
          code,
          receipt ? JSON.stringify(receipt) : null,
          next,
          this.now(),
          id,
          now + 60000,
        );
    try {
      this.requireOwnership(claimed.run_id);
      const run = this.db.sqlite
          .query<any, [string]>("SELECT * FROM notification_runs WHERE id=?")
          .get(claimed.run_id),
        actor = scheduledActor(this.db, run.user_id, run.grant_id),
        sites = JSON.parse(run.site_ids);
      const channel = this.service.channel(run.team_id, claimed.channel_id),
        credential = this.service.credential(run.team_id, channel.credentialId);
      this.service.authorize(
        actor,
        run.team_id,
        [
          "notifications:send",
          ...(sites.length ? ["analytics:read" as const] : []),
        ],
        sites.length ? sites : channel.siteIds,
        [claimed.channel_id],
      );
      if (run.expires_at <= now || !run.payload) {
        finish("skipped", "report_expired");
        return;
      }
      if (
        channel.version !== claimed.channel_version ||
        credential.version !== claimed.credential_version ||
        channel.status === "archived" ||
        (run.status !== "test" && channel.status !== "active") ||
        sites.some((site: string) => !channel.siteIds.includes(site))
      ) {
        finish("skipped", "channel_changed");
        return;
      }
      if (run.rule_id) {
        const rule = this.service.rule(run.team_id, run.rule_id);
        if (
          rule.version !== run.rule_version ||
          ["paused", "archived"].includes(rule.status) ||
          (run.status === "scheduled" && rule.status !== "active")
        ) {
          finish("skipped", "rule_changed");
          return;
        }
      }
      if (claimed.attempts >= this.limits.attempts) {
        finish("failed", "attempts_exhausted");
        return;
      }
      const parameters = {
          ...channel.parameters,
          ...this.service.credentialParameters(credential),
        },
        payload = JSON.parse(run.payload);
      // Reserve recipient, team-day and minute budgets together before any provider call.
      // IMMEDIATE serializes policy reads and reservations across application processes.
      const { retryAt, emailCode } = this.db.sqlite.transaction(() => {
        const settings = channel.provider === "email" ? emailLimitSettings(this.db) : null;
        if (settings?.teamEmailChannels === 0)
          return { retryAt: null, emailCode: "email_channels_disabled" };
        if (settings && !this.email)
          return { retryAt: null, emailCode: "email_not_configured" };
        // Minute indices let the existing cleanup retain daily budgets for ten days.
        const emailDay = settings ? {
          bucket: `email-day:${run.team_id}`,
          window: Math.floor(now / 86400000) * 1440,
        } : null;
        if (emailDay && settings) {
          const used = this.db.sqlite
            .query<{ count: number }, [string, number]>(
              "SELECT count FROM notification_rate_usage WHERE bucket=? AND window=?",
            ).get(emailDay.bucket, emailDay.window)?.count ?? 0;
          if (used >= settings.teamDailyNotificationEmails)
            return { retryAt: null, emailCode: "team_email_daily_limit" };
          try {
            checkEmailQuota(this.db, String(parameters.email), now);
          } catch (error) {
            if (error instanceof HttpError && error.status === 429)
              return { retryAt: null, emailCode: "recipient_email_daily_limit" };
            throw error;
          }
        }
        const retryAt = this.rate([
          { bucket: `team:${run.team_id}`, windowMs: 60000, limit: this.limits.team },
          { bucket: `channel:${channel.id}`, windowMs: 60000, limit: this.limits.channel },
        ]);
        if (!retryAt && emailDay) {
          consumeEmailQuota(this.db, String(parameters.email), now);
          this.db.sqlite
            .query(
              "INSERT INTO notification_rate_usage VALUES (?,?,1) ON CONFLICT(bucket,window) DO UPDATE SET count=count+1",
            ).run(emailDay.bucket, emailDay.window);
        }
        return { retryAt, emailCode: null };
      }).immediate();
      if (emailCode) {
        // Do not postpone a report to another day just to bypass a daily quota.
        finish(emailCode === "email_not_configured" ? "failed" : "skipped", emailCode);
        return;
      }
      if (retryAt) {
        finish(
          run.status === "test" ? "failed" : "retrying",
          "local_rate_limited",
          null,
          retryAt,
        );
        return;
      }
      this.db.sqlite
        .query(
          "UPDATE notification_deliveries SET attempts=attempts+1 WHERE id=?",
        )
        .run(id);
      const outcome =
        channel.provider === "email"
          ? await this.sendEmail(String(parameters.email), payload, id, now)
          : await sendNotification(
              channel.provider,
              parameters,
              payload,
              id,
              this.options.transport,
              now,
            );
      const exhausted =
        run.status === "test" || claimed.attempts + 1 >= this.limits.attempts;
      // Ambiguous receipts require explicit manual retry: never claim recipient delivery.
      const state =
        outcome.status === "retrying" && exhausted ? "failed" : outcome.status;
      const delay = Math.max(
        outcome.retryAfterMs || 0,
        Math.min(900000, 2000 * 2 ** claimed.attempts) *
          (0.8 + Math.random() * 0.4),
      );
      finish(
        state,
        outcome.code ?? null,
        outcome.receipt,
        state === "retrying" ? now + Math.ceil(delay) : now,
      );
    } catch (error) {
      finish(
        error instanceof HttpError && [403, 404].includes(error.status)
          ? "skipped"
          : "failed",
        error instanceof HttpError && [403, 404].includes(error.status)
          ? "authorization_revoked"
          : "configuration_unavailable",
      );
    }
  }
  private async sendEmail(
    to: string,
    message: NotificationMessage,
    id: string,
    now: number,
  ): Promise<ProviderOutcome> {
    if (!this.email) return { status: "failed", code: "email_not_configured" };
    const result = await this.email({
      to,
      ...renderNotificationEmail(message),
      idempotencyKey: `evumi-delivery-${id}`,
    });
    return result.status === "accepted"
      ? {
          status: "accepted",
          receipt: {
            provider: "email",
            acceptedAt: now,
            ...(result.messageId ? { messageId: result.messageId } : {}),
          },
        }
      : result;
  }
  async dispatch(queue: Pick<NotificationQueue, "enqueue">) {
    if (this.dispatching) return;
    this.dispatching = true;
    try {
      const now = this.now();
      this.db.sqlite
        .query(
          "UPDATE notification_deliveries SET status='ambiguous',error_code='worker_receipt_lost',lease_until=NULL,updated_at=? WHERE status='sending' AND lease_until<=?",
        )
        .run(now, now);
      const due = this.db.sqlite
        .query<
          { id: string },
          [number]
        >("SELECT id FROM notification_deliveries WHERE status IN ('queued','retrying') AND next_attempt_at<=? ORDER BY next_attempt_at LIMIT 20")
        .all(now);
      for (const row of due) await queue.enqueue(row.id);
      if (now - this.cleanupAt > 3600000) {
        this.cleanupAt = now;
        this.db.sqlite.transaction(() => {
          this.db.sqlite
            .query("DELETE FROM notification_previews WHERE expires_at<?")
            .run(now);
          this.db.sqlite
            .query(
              "UPDATE notification_runs SET payload=NULL WHERE created_at<? AND payload IS NOT NULL",
            )
            .run(now - 7 * 86400000);
          // Threshold rules record a no-send evaluation every five minutes; keep only a week of them,
          // while preserving the latest evaluation of each current rule version so pruning never
          // falls back to an older 'scheduled' run's stale anomalyAlerting / alertBaselines map.
          this.db.sqlite
            .query(
              `DELETE FROM notification_runs
               WHERE status='evaluated'
                 AND created_at<?
                 AND (
                   rule_id IS NULL
                   OR NOT EXISTS (
                     SELECT 1 FROM notification_rules nr
                     WHERE nr.id=notification_runs.rule_id
                       AND nr.version=notification_runs.rule_version
                   )
                   OR EXISTS (
                     SELECT 1 FROM notification_runs newer
                     WHERE newer.rule_id=notification_runs.rule_id
                       AND newer.rule_version=notification_runs.rule_version
                       AND newer.status IN ('scheduled','evaluated')
                       AND (
                         newer.created_at>notification_runs.created_at
                         OR (newer.created_at=notification_runs.created_at AND newer.id>notification_runs.id)
                       )
                   )
                 )`,
            )
            .run(now - 7 * 86400000);
          this.db.sqlite
            .query("DELETE FROM notification_idempotency WHERE created_at<?")
            .run(now - 7 * 86400000);
          this.db.sqlite
            .query(
              `DELETE FROM notification_runs
               WHERE created_at<?
                 AND NOT EXISTS(SELECT 1 FROM notification_deliveries d WHERE d.run_id=notification_runs.id AND d.status IN ('queued','retrying','sending'))
                 AND NOT (
                   rule_id IS NOT NULL
                   AND status IN ('scheduled','evaluated')
                   AND EXISTS (
                     SELECT 1 FROM notification_rules nr
                     WHERE nr.id=notification_runs.rule_id
                       AND nr.version=notification_runs.rule_version
                       AND nr.alerting=1
                   )
                   AND NOT EXISTS (
                     SELECT 1 FROM notification_runs newer
                     WHERE newer.rule_id=notification_runs.rule_id
                       AND newer.rule_version=notification_runs.rule_version
                       AND newer.status IN ('scheduled','evaluated')
                       AND (
                         newer.created_at>notification_runs.created_at
                         OR (newer.created_at=notification_runs.created_at AND newer.id>notification_runs.id)
                       )
                   )
                 )`,
            )
            .run(now - 90 * 86400000);
          this.db.sqlite
            .query("DELETE FROM notification_audit WHERE created_at<?")
            .run(now - 90 * 86400000);
          this.db.sqlite
            .query(
              // email-day windows are minute indices, so the ten-day minute bound keeps them long enough.
              "DELETE FROM notification_rate_usage WHERE (bucket LIKE 'test:%' AND window<?) OR (bucket NOT LIKE 'test:%' AND window<?)",
            )
            .run(
              Math.floor(now / 300000) - 2880,
              Math.floor(now / 60000) - 14400,
            );
        })();
      }
    } finally {
      this.dispatching = false;
    }
  }
  async schedule() {
    if (this.scheduling) return;
    this.scheduling = true;
    try {
      const now = this.now(),
        due = this.db.sqlite
          .query<
            {
              id: string;
              team_id: string;
              next_run_at: number;
              occurrence_at: number | null;
            },
            [number, number]
          >(
            "SELECT id,team_id,next_run_at,occurrence_at FROM notification_rules WHERE status='active' AND next_run_at<=? AND (evaluation_lease_until IS NULL OR evaluation_lease_until<=?) ORDER BY next_run_at LIMIT 3",
          )
          .all(now, now);
      for (const row of due) {
        const lease = this.now() + 1800000;
        const claimed = this.db.sqlite
          .query(
            "UPDATE notification_rules SET evaluation_lease_until=? WHERE id=? AND status='active' AND next_run_at=? AND (evaluation_lease_until IS NULL OR evaluation_lease_until<=?)",
          )
          .run(lease, row.id, row.next_run_at, this.now()).changes;
        if (!claimed) continue;
        try {
          await this.evaluate(
            row.team_id,
            row.id,
            row.occurrence_at ?? row.next_run_at,
          );
        } finally {
          this.db.sqlite
            .query(
              "UPDATE notification_rules SET evaluation_lease_until=NULL WHERE id=? AND evaluation_lease_until=?",
            )
            .run(row.id, lease);
        }
      }
    } finally {
      this.scheduling = false;
    }
  }
  /** A schedule acts for the rule's author without a sign-in; see deliver(). */
  private async evaluate(teamId: string, id: string, at: number) {
    return this.db.asMachine(() => this.evaluateRule(teamId, id, at));
  }
  private async evaluateRule(teamId: string, id: string, at: number) {
    const rule = this.service.rule(teamId, id),
      now = this.now(),
      maxAge = occurrenceMaxAgeMs(rule.config);
    // Check expiry before querying analytics, including after a long process outage.
    if (maxAge !== null && now - at >= maxAge) {
      this.db.sqlite
        .query(
          "UPDATE notification_rules SET next_run_at=?,occurrence_at=NULL,last_state='occurrence_expired' WHERE id=? AND version=?",
        )
        .run(nextScheduleOccurrence(rule.config, now), id, rule.version);
      return;
    }
    // First enable establishes a future occurrence. No surprise historical summary on save.
    if (!rule.lastState) {
      this.db.sqlite
        .query(
          "UPDATE notification_rules SET next_run_at=?,occurrence_at=NULL,last_state='scheduled' WHERE id=? AND version=?",
        )
        .run(nextScheduleOccurrence(rule.config, now), id, rule.version);
      return;
    }
    const occurrence =
      rule.config.kind === "monthly"
        ? `${id}:${statsDate(at, rule.config.timezone).slice(0, 7)}`
        : rule.config.kind === "daily" || rule.config.kind === "weekly"
          ? `${id}:${statsDate(at, rule.config.timezone)}`
          : rule.config.kind === "anomaly"
            ? `${id}:${anomalyWindow(at, rule.config.timezone, rule.config.anomalyGranularity).label}`
            : `${id}:${Math.floor(at / 300000)}`;
    if (
      this.db.sqlite
        .query(
          "SELECT 1 FROM notification_runs WHERE team_id=? AND occurrence=?",
        )
        .get(teamId, occurrence)
    ) {
      this.db.sqlite
        .query(
          "UPDATE notification_rules SET next_run_at=?,occurrence_at=NULL WHERE id=? AND version=?",
        )
        .run(nextScheduleOccurrence(rule.config, now), id, rule.version);
      return;
    }
    try {
      const actor = scheduledActor(this.db, rule.userId, rule.grantId);
      this.service.authorize(
        actor,
        teamId,
        ["notifications:read", "notifications:send", "analytics:read"],
        rule.config.siteIds,
        rule.config.channelIds,
      );
      const report = await this.buildReport(actor, rule, at);
      this.db.sqlite.transaction(() => {
        if (this.service.rule(teamId, id).version !== rule.version) return;
        if (maxAge !== null && this.now() - at >= maxAge) {
          this.db.sqlite
            .query(
              "UPDATE notification_rules SET next_run_at=?,occurrence_at=NULL,last_state='occurrence_expired' WHERE id=? AND version=?",
            )
            .run(
              nextScheduleOccurrence(rule.config, this.now()),
              id,
              rule.version,
            );
          return;
        }
        this.service.authorize(
          actor,
          teamId,
          ["notifications:send", "analytics:read"],
          rule.config.siteIds,
          rule.config.channelIds,
        );
        const state = this.db.sqlite
          .query<
            {
              consecutive: number;
              last_sent_at: number | null;
              alerting: number;
            },
            [string]
          >(
            "SELECT consecutive,last_sent_at,alerting FROM notification_rules WHERE id=?",
          )
          .get(id)!;
        const summary = isSummaryRuleKind(rule.config.kind),
          anomaly = rule.config.kind === "anomaly";
        const previousEvidence =
          anomaly || (!summary && rule.config.operator === "below")
            ? this.db.sqlite
                .query<
                  { evidence: string | null },
                  [string, number]
                >("SELECT evidence FROM notification_runs WHERE rule_id=? AND rule_version=? AND status IN ('scheduled','evaluated') ORDER BY created_at DESC,id DESC LIMIT 1")
                .get(id, rule.version)
            : null;
        const parsedEvidence = previousEvidence?.evidence
          ? JSON.parse(previousEvidence.evidence)
          : {};
        const priorBaselines: Record<string, AlertBaseline> =
          parsedEvidence.alertBaselines ?? {};
        const hasPriorAnomalyMap =
          Boolean(parsedEvidence.anomalyAlerting) &&
          typeof parsedEvidence.anomalyAlerting === "object";
        const priorAnomalyAlerting: Record<string, "spike" | "drop"> =
          anomaly && state.alerting && hasPriorAnomalyMap
            ? parsedEvidence.anomalyAlerting
            : {};
        const legacyAnomalyAlerting = Boolean(
          anomaly && state.alerting && !hasPriorAnomalyMap,
        );
        const alertBaselines: Record<string, AlertBaseline> = {};
        // The value each site was judged on (a held-baseline change may differ from the rolling delta).
        const alertValues: Record<string, number> = {};
        let qualifies = summary;
        const anomalyStates: string[] = [];
        const nextAnomalyAlerting: Record<string, "spike" | "drop"> = {};
        const recoveredSiteIds = new Set<string>();
        let anomalyTriggered = false;
        if (anomaly) {
          for (const r of report.reports) {
            const found = (r as { anomaly?: SiteAnomaly }).anomaly;
            if (!found) continue;
            anomalyStates.push(found.state);
            if (typeof found.deviation === "number")
              alertValues[r.siteId] = found.deviation;
            const prior = priorAnomalyAlerting[r.siteId];
            if (found.state === "spike" || found.state === "drop") {
              nextAnomalyAlerting[r.siteId] = found.state;
              if (!legacyAnomalyAlerting && prior !== found.state)
                anomalyTriggered = true;
            } else if (found.state === "normal") {
              if (prior !== undefined || legacyAnomalyAlerting)
                recoveredSiteIds.add(r.siteId);
            } else if (prior !== undefined) {
              // Site gave no evidence (learning / low_volume / skipped): hold only its own episode.
              nextAnomalyAlerting[r.siteId] = prior;
            }
          }
          qualifies = anomalyStates.some((v) => v === "spike" || v === "drop");
        } else if (!summary) {
          // Any breaching site qualifies; otherwise one unreadable site defers instead of reporting healthy.
          const outcomes = report.reports.map((r) => {
            const index = r.comparison.metrics.indexOf(rule.config.metric),
              visitorIndex = r.comparison.metrics.indexOf("visitors"),
              base = r.comparison.results[0];
            // Once a drop is confirmed, keep that site's baseline until recovery. Rolling empty
            // windows must not erase a real outage before its consecutive threshold is reached.
            const held =
              rule.config.operator === "below"
                ? priorBaselines[r.siteId]
                : undefined;
            if (held) alertBaselines[r.siteId] = held;
            const baseline = held ?? {
              visitors: base?.previous?.[visitorIndex],
              metric:
                typeof base?.previous?.[index] === "number"
                  ? base.previous[index]
                  : null,
              observedAt: at,
            };
            const sample =
              rule.config.operator === "below"
                ? baseline.visitors
                : r.values.visitors;
            if (typeof sample !== "number") return "deferred";
            if (sample < rule.config.minVisitors) return "deferred";
            const value =
              rule.config.kind === "change"
                ? held
                  ? metricDelta(
                      rule.config.metric,
                      r.values[rule.config.metric],
                      held.metric,
                    ).change
                  : base?.deltas[index]?.change
                : r.values[rule.config.metric];
            if (typeof value !== "number") return "deferred";
            alertValues[r.siteId] = value;
            const breached =
              rule.config.operator === "above"
                ? value > rule.config.threshold
                : value < rule.config.threshold;
            if (breached && rule.config.operator === "below")
              alertBaselines[r.siteId] = { ...baseline, visitors: sample };
            if (!breached) delete alertBaselines[r.siteId];
            return breached ? "qualifies" : "healthy";
          });
          qualifies = outcomes.includes("qualifies");
          if (!qualifies && outcomes.includes("deferred"))
            throw new HttpError(
              503,
              "Sample or comparison baseline is insufficient; evaluation deferred",
            );
        }
        const consecutive = qualifies ? state.consecutive + 1 : 0;
        const anomalyWasAlerting =
          anomaly &&
          (Object.keys(priorAnomalyAlerting).length > 0 ||
            legacyAnomalyAlerting);
        const anomalyAlertFire =
          anomaly &&
          qualifies &&
          // An ongoing same-direction anomaly alerts once; direction flips or newly affected sites fire again.
          anomalyTriggered &&
          consecutive >= rule.config.consecutive &&
          (!state.last_sent_at ||
            now - state.last_sent_at >= rule.config.cooldownMinutes * 60000);
        const priorAlertingStillActive =
          anomaly &&
          Object.keys(nextAnomalyAlerting).some(
            (siteId) => priorAnomalyAlerting[siteId] !== undefined,
          );
        // Legacy rows without per-site state stay unresolved while any site reports learning/low_volume/skipped.
        const legacyUnresolved =
          legacyAnomalyAlerting &&
          anomalyStates.some(
            (v) => v !== "normal" && v !== "spike" && v !== "drop",
          );
        // Legacy rows without per-site state only clear once every site reports normal.
        const anomalyHasRemaining =
          Object.keys(nextAnomalyAlerting).length > 0 ||
          (legacyAnomalyAlerting &&
            !anomalyStates.every((v) => v === "normal"));
        // Modern episodes clear once every previously alerted site is clear and no new anomaly
        // alert is firing to carry the episode forward (a suppressed new site must not drop recovery).
        const anomalyCleared =
          anomaly &&
          anomalyWasAlerting &&
          (legacyAnomalyAlerting
            ? !anomalyHasRemaining
            : !anomalyAlertFire && !priorAlertingStillActive);
        const recovery =
          !summary &&
          rule.config.recovery &&
          (anomaly ? anomalyCleared : !qualifies && !!state.alerting);
        const fire =
          summary ||
          recovery ||
          (anomaly
            ? anomalyAlertFire
            : qualifies &&
              consecutive >= rule.config.consecutive &&
              (!state.last_sent_at ||
                now - state.last_sent_at >= rule.config.cooldownMinutes * 60000));
        // If an anomaly trigger was suppressed (e.g. by cooldown or consecutive > 1), preserve
        // prior per-site state for already-alerted sites without marking un-notified sites as alerted.
        const savedAnomalyAlerting: Record<string, "spike" | "drop"> = {};
        if (anomaly) {
          for (const [siteId, dir] of Object.entries(nextAnomalyAlerting)) {
            const prior = priorAnomalyAlerting[siteId];
            if (anomalyAlertFire || legacyAnomalyAlerting || prior === dir)
              savedAnomalyAlerting[siteId] = dir;
            else if (prior !== undefined) savedAnomalyAlerting[siteId] = prior;
          }
        }
        if (recovery) {
          report.message.title =
            (rule.config.language === "zh" ? "已恢复：" : "Recovered: ") +
            rule.name;
        }
        const evidence = JSON.stringify({
          qualifies,
          consecutive,
          readiness: report.readiness,
          alertBaselines,
          // Keep legacy alerting unresolved while any site is inconclusive so the next run does
          // not read an empty `anomalyAlerting: {}` map and drop recovery permanently.
          ...(anomaly && !legacyUnresolved
            ? { anomalyAlerting: savedAnomalyAlerting }
            : {}),
        });
        if (!summary) {
          const sentences = anomaly
            ? report.reports.flatMap((r) => {
                const found = (r as { anomaly?: SiteAnomaly }).anomaly;
                return found
                  ? [
                      `${report.reports.length > 1 ? `${r.domain} · ` : ""}${anomalySentence(
                        rule.config.language,
                        rule.config.metric,
                        found,
                        recoveredSiteIds.has(r.siteId),
                      )}`,
                    ]
                  : [];
              })
            : [];
          if (anomaly) report.message.text = sentences.join("\n");
          report.message.data = {
            ...object(report.message.data),
            alertBaselines,
            // The condition that fired (or cleared), for structured cards such as Honk.
            alert: {
              metric: rule.config.metric,
              operator: rule.config.operator,
              threshold: rule.config.threshold,
              windowMinutes: rule.config.windowMinutes,
              recovered: recovery,
              values: alertValues,
              ...(anomaly ? { summary: sentences.join("\n") } : {}),
            },
          };
          for (const r of anomaly ? [] : report.reports) {
            const held = priorBaselines[r.siteId];
            if (!held) continue;
            const label =
              rule.config.language === "zh"
                ? "本次告警沿用已确认基准"
                : "Confirmed alert baseline retained";
            report.message.text += `\n${r.domain} · ${label}: ${rule.config.metric}=${held.metric ?? "—"}, visitors=${held.visitors} (${new Date(held.observedAt).toISOString()})`;
          }
        }
        if (fire)
          this.createRun(
            actor,
            teamId,
            occurrence,
            rule,
            rule.config.channelIds,
            rule.config.siteIds,
            report.message,
            "scheduled",
            summary ? Math.max(0, at + 86400000 - this.now()) : 3600000,
          );
        else
          this.db.sqlite
            .query(
              "INSERT INTO notification_runs VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
            )
            .run(
              crypto.randomUUID(),
              teamId,
              id,
              rule.version,
              occurrence,
              JSON.stringify(rule.config.siteIds),
              actor.userId,
              rule.grantId,
              "evaluated",
              evidence,
              null,
              now,
              now + 3600000,
            );
        if (fire)
          this.db.sqlite
            .query(
              "UPDATE notification_runs SET evidence=? WHERE team_id=? AND occurrence=?",
            )
            .run(evidence, teamId, occurrence);
        this.db.sqlite
          .query(
            "UPDATE notification_rules SET next_run_at=?,occurrence_at=NULL,last_state=?,consecutive=?,last_sent_at=?,alerting=? WHERE id=? AND version=?",
          )
          .run(
            nextScheduleOccurrence(rule.config, now),
            fire
              ? "queued"
              : qualifies
                ? "qualifying"
                : anomaly &&
                    anomalyStates.length > 0 &&
                    anomalyStates.every(
                      (v) => v === "learning" || v === "skipped",
                    )
                  ? "learning"
                  : anomaly &&
                      anomalyStates.length > 0 &&
                      !anomalyStates.includes("normal")
                    ? "low_volume"
                    : "healthy",
            consecutive,
            fire && !recovery ? now : state.last_sent_at,
            anomaly
              ? Object.keys(savedAnomalyAlerting).length > 0 ||
                (legacyAnomalyAlerting && anomalyHasRemaining)
                ? 1
                : 0
              : qualifies
                ? fire
                  ? 1
                  : state.alerting
                : 0,
            id,
            rule.version,
          );
      })();
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 503,
        denied = [403, 404].includes(status),
        // Missing goals, oversized reports and disabled channels never clear by retrying.
        invalid = [400, 409, 413].includes(status);
      if (denied || invalid) {
        this.db.sqlite
          .query(
            "UPDATE notification_rules SET status='paused',next_run_at=NULL,occurrence_at=NULL,consecutive=0,alerting=0,last_state=? WHERE id=? AND version=?",
          )
          .run(
            denied ? "authorization_revoked" : "configuration_invalid",
            id,
            rule.version,
          );
        return;
      }
      // Transient deferral keeps the streak. Windowed rules retry their own window until maxAge, then move on.
      const expired = maxAge !== null && now - at >= maxAge;
      this.db.sqlite
        .query(
          "UPDATE notification_rules SET next_run_at=?,occurrence_at=?,last_state=? WHERE id=? AND version=?",
        )
        .run(
          expired ? nextScheduleOccurrence(rule.config, now) : now + 300000,
          maxAge !== null && !expired ? at : null,
          expired ? "occurrence_expired" : "evaluation_deferred",
          id,
          rule.version,
        );
    }
  }
}
