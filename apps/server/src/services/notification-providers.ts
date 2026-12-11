import { request } from "node:https";
import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { createHash, createHmac } from "node:crypto";
import { Honk } from "@evumi/honk";
import { renderHonkCard } from "./notification-honk";
import {
  copy as reportCopy,
  delta as siteDelta,
  formatDelta,
  formatValue,
  type Copy as ReportCopy,
  type Ranked,
  type ReportData,
  type SiteReport,
} from "./notification-email";
import {
  validProviderParameters,
  type NotificationProvider,
  type ProviderParameters,
  type NotificationMessage,
} from "@evumi/shared";

const blocked = new BlockList();
for (const [ip, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const)
  blocked.addSubnet(ip, bits, "ipv4");
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
for (const [ip, bits] of [
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20],
] as const)
  blocked.addSubnet(ip, bits, "ipv6");
export function publicNotificationAddress(ip: string) {
  if (isIP(ip) === 4) return !blocked.check(ip, "ipv4");
  return (
    isIP(ip) === 6 && globalV6.check(ip, "ipv6") && !blocked.check(ip, "ipv6")
  );
}
export type ProviderResponse = {
  status: number;
  body: string;
  retryAfter?: string;
};
export class NotificationTransportError extends Error {
  constructor(
    readonly code: string,
    readonly ambiguous = false,
  ) {
    super(code);
  }
}
export type NotificationTransport = (
  url: string,
  body: string,
  headers: Record<string, string>,
) => Promise<ProviderResponse>;

type NotificationNetwork = {
  resolve?: (host: string) => Promise<{ address: string; family: number }[]>;
  request?: typeof request;
  timeoutMs?: number;
};

/** Connect to a validated literal IP, with the original TLS identity and Host header. */
export function createNotificationTransport(
  network: NotificationNetwork = {},
): NotificationTransport {
  return async (raw, body, headers) => {
    const url = new URL(raw),
      host = url.hostname.replace(/^\[|\]$/g, "");
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.hash ||
      (url.port && url.port !== "443") ||
      host === "localhost" ||
      /\.(local|internal|localhost)$/.test(host)
    )
      throw new NotificationTransportError("destination_blocked");
    if (Buffer.byteLength(body) > 65536)
      throw new NotificationTransportError("payload_too_large");
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const addresses = await Promise.race([
      isIP(host)
        ? Promise.resolve([{ address: host, family: isIP(host) }])
        : (
            network.resolve ??
            ((host) => lookup(host, { all: true, verbatim: true }))
          )(host),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(
          () => reject(new NotificationTransportError("dns_timeout")),
          3000,
        );
      }),
    ])
      .catch(() => {
        throw new NotificationTransportError("dns_unavailable");
      })
      .finally(() => clearTimeout(timeout));
    if (
      !addresses.length ||
      addresses.some((a) => !publicNotificationAddress(a.address))
    )
      throw new NotificationTransportError("destination_blocked");
    const target =
      addresses.find((address) => address.family === 4) ?? addresses[0]!;
    return new Promise((resolve, reject) => {
      let written = false,
        settled = false;
      const fail = (code: string, uncertain = written) => {
        if (settled) return;
        settled = true;
        clearTimeout(deadline);
        reject(new NotificationTransportError(code, uncertain));
      };
      const req = (network.request ?? request)(
        url,
        {
          method: "POST",
          agent: false,
          hostname: target.address,
          family: target.family,
          servername: isIP(host) ? undefined : host,
          headers: {
            ...headers,
            host: url.host,
            "content-type": "application/json",
            "content-length": String(Buffer.byteLength(body)),
          },
        },
        (res) => {
          let size = 0;
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > 65536) {
              fail("response_too_large");
              res.destroy();
              req.destroy();
            } else chunks.push(chunk);
          });
          res.on("end", () => {
            if (settled) return;
            settled = true;
            clearTimeout(deadline);
            resolve({
              status: res.statusCode ?? 0,
              body: Buffer.concat(chunks).toString(),
              retryAfter:
                typeof res.headers["retry-after"] === "string"
                  ? res.headers["retry-after"]
                  : undefined,
            });
          });
          res.on("error", () => fail("response_lost"));
        },
      );
      const deadline = setTimeout(() => {
        fail("delivery_timeout");
        req.destroy();
      }, network.timeoutMs ?? 10000);
      req.on("error", (error: NodeJS.ErrnoException) => {
        // These failures occur before an HTTP request can reach the recipient.
        const beforeSend = [
          "ECONNREFUSED",
          "ENETUNREACH",
          "EHOSTUNREACH",
          "ENOTFOUND",
          "ERR_TLS_CERT_ALTNAME_INVALID",
          "CERT_HAS_EXPIRED",
          "DEPTH_ZERO_SELF_SIGNED_CERT",
          "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
          "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
        ].includes(error.code ?? "");
        fail("network_error", !beforeSend && written);
      });
      // Bun's ClientRequest socket does not emit Node's secureConnect event.
      // A literal, prevalidated destination prevents DNS rebinding; HTTPS still
      // verifies the original hostname before transmitting credentials or a body.
      // Once dispatched, treat an unproven outcome as uncertain rather than retry.
      written = true;
      req.end(body);
    });
  };
}
export const safeNotificationPost = createNotificationTransport();

type AlertPayloadData = {
  metric: string;
  operator: "above" | "below";
  threshold: number;
  windowMinutes: number;
  recovered: boolean;
  values?: Record<string, number>;
  /** Anomaly rules: the sentence(s) stating observed value, expected range, baseline and sensitivity. */
  summary?: string;
};
type StructuredReportData = ReportData & { alert?: AlertPayloadData };

export const DISCORD_COLOR_REPORT = 0x6366f1;
export const DISCORD_COLOR_ALERT_RED = 0xef4444;
export const DISCORD_COLOR_ALERT_AMBER = 0xf59e0b;
export const DISCORD_COLOR_RECOVERED = 0x22c55e;

const extraCopy = {
  en: {
    monthly: "Monthly report",
    previousMonth: "vs previous month",
    previousWindow: "vs previous window",
    vsExpected: "vs expected",
    status: "Status",
    triggered: "Triggered",
    recovered: "Recovered",
    above: "above",
    below: "below",
    changeAbove: "change above",
    changeBelow: "change below",
    window: (minutes: number) =>
      minutes % 60 ? `last ${minutes} min` : `last ${minutes / 60} h`,
    moreSites: (n: number) => `+${n} more sites`,
  },
  zh: {
    monthly: "月报",
    previousMonth: "较上月",
    previousWindow: "较上一窗口",
    vsExpected: "较预期",
    status: "状态",
    triggered: "已触发",
    recovered: "已恢复",
    above: "高于",
    below: "低于",
    changeAbove: "变化高于",
    changeBelow: "变化低于",
    window: (minutes: number) =>
      minutes % 60 ? `最近 ${minutes} 分钟` : `最近 ${minutes / 60} 小时`,
    moreSites: (n: number) => `另有 ${n} 个站点`,
  },
};

const cutText = (value: string, max: number) =>
  [...value].length > max
    ? `${[...value].slice(0, Math.max(1, max - 1)).join("")}…`
    : value;
const escapeSlack = (value: unknown) =>
  String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
const safeHttpUrl = (raw: string): string => {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:" || parsed.protocol === "http:"
      ? parsed.href
      : "";
  } catch {
    return "";
  }
};
const isSummaryKind = (kind?: string) =>
  kind === "daily" || kind === "weekly" || kind === "monthly";

function formatReportDate(at: number, timezone: string, language: "en" | "zh") {
  return new Intl.DateTimeFormat(language === "zh" ? "zh-CN" : "en-US", {
    timeZone: timezone,
    year: "numeric",
    month: language === "zh" ? "long" : "short",
    day: "numeric",
  }).format(at);
}

function reportPeriodText(
  site: SiteReport,
  kind: string,
  language: "en" | "zh",
) {
  const start = formatReportDate(site.start, site.timezone, language);
  return kind === "weekly" || kind === "monthly"
    ? `${start} – ${formatReportDate(site.end - 1, site.timezone, language)}`
    : start;
}

function reportLabels(kind: string, language: "en" | "zh") {
  const t = reportCopy[language],
    e = extraCopy[language];
  const period =
    kind === "monthly"
      ? e.monthly
      : kind === "weekly"
        ? t.weekly
        : t.daily;
  const compare =
    kind === "monthly"
      ? e.previousMonth
      : kind === "weekly"
        ? t.previousWeek
        : t.previousDay;
  return { t, e, period, compare };
}

function selectedMetrics(data: StructuredReportData, sites: SiteReport[]) {
  const canonical = [
    "visitors",
    "pageviews",
    "visits",
    "views_per_visit",
    "visit_duration",
    "bounce_rate",
  ];
  return [
    ...new Set(
      data.metrics ??
        canonical.filter((metric) =>
          sites.some((site) => Object.hasOwn(site.values, metric)),
        ),
    ),
  ];
}

function alertConditionText(
  alert: AlertPayloadData,
  kind: string,
  t: ReportCopy,
  e: (typeof extraCopy)["en"],
) {
  if (alert.summary) return alert.summary;
  const metricName = t[alert.metric as keyof ReportCopy] ?? alert.metric;
  const isChange = kind === "change";
  const thresholdText = isChange
    ? formatDelta({
        change: alert.threshold,
        unit:
          alert.metric === "bounce_rate" ? "percentage_points" : undefined,
      }).replace(/^\+/, "")
    : formatValue(alert.metric, alert.threshold, t);
  const op = isChange
    ? alert.operator === "above"
      ? e.changeAbove
      : e.changeBelow
    : alert.operator === "above"
      ? e.above
      : e.below;
  return `${metricName} ${op} ${thresholdText} · ${e.window(alert.windowMinutes)}`;
}

function formatRankingLines(
  ranked: Ranked | undefined,
  direct: string,
  t: ReportCopy,
  escape: (v: unknown) => string,
) {
  if (!ranked?.results.length) return "";
  return ranked.results
    .slice(0, 5)
    .map(
      (r, i) =>
        `${i + 1}. ${escape(cutText(String(r.dimensions[0] || direct), 48))} — *${escape(formatValue("visitors", r.metrics[0] as number, t))}*`,
    )
    .join("\n");
}

const escapeDiscord = (value: unknown) =>
  String(value).replace(/[\\[\]()*_~`<>]/g, "\\$&");

function formatDiscordRankingLines(
  ranked: Ranked | undefined,
  direct: string,
  t: ReportCopy,
) {
  if (!ranked?.results.length) return "";
  return ranked.results
    .slice(0, 5)
    .map(
      (r, i) =>
        `${i + 1}. ${escapeDiscord(cutText(String(r.dimensions[0] || direct), 48))} — **${formatValue("visitors", r.metrics[0] as number, t)}**`,
    )
    .join("\n");
}

/** Build a Slack Block Kit payload (header, metric fields, rankings, alerts, link). */
export function renderSlackPayload(message: NotificationMessage): {
  text: string;
  blocks: Record<string, unknown>[];
} {
  const data = (message.data ?? {}) as StructuredReportData;
  const language: "en" | "zh" = data.language === "zh" ? "zh" : "en";
  const t = reportCopy[language],
    e = extraCopy[language];
  const url = safeHttpUrl(message.reportUrl);
  const blocks: Record<string, unknown>[] = [];
  const sites = data.sites ?? [];

  if (sites.length && isSummaryKind(data.kind)) {
    const kind = data.kind!;
    const { period, compare } = reportLabels(kind, language);
    const metrics = selectedMetrics(data, sites);
    const headerTitle =
      sites.length === 1
        ? `${sites[0]!.domain} · ${period}`
        : `${message.title} · ${period}`;
    blocks.push({
      type: "header",
      text: { type: "plain_text", text: cutText(headerTitle, 150), emoji: true },
    });
    const shown = sites.slice(0, 5);
    shown.forEach((site, idx) => {
      if (idx > 0) blocks.push({ type: "divider" });
      const prefix = sites.length > 1 ? `*${escapeSlack(site.domain)}* · ` : "";
      blocks.push({
        type: "context",
        elements: [
          {
            type: "mrkdwn",
            text: `${prefix}${escapeSlack(reportPeriodText(site, kind, language))} (${escapeSlack(site.timezone)}) · ${escapeSlack(compare)}`,
          },
        ],
      });
      const metricFields = metrics.slice(0, 10).map((metric) => {
        const label = t[metric as keyof ReportCopy] ?? metric;
        const val = formatValue(metric, site.values[metric], t);
        const chg = formatDelta(siteDelta(site, metric));
        return {
          type: "mrkdwn",
          text: `*${escapeSlack(label)}*\n${escapeSlack(val)} (${escapeSlack(chg)})`,
        };
      });
      if (metricFields.length) {
        blocks.push({ type: "section", fields: metricFields });
      }
      const sources = formatRankingLines(
        site.topSources,
        t.direct,
        t,
        escapeSlack,
      );
      const pages = formatRankingLines(site.topPages, t.direct, t, escapeSlack);
      if (sources && pages) {
        blocks.push({
          type: "section",
          fields: [
            { type: "mrkdwn", text: `*${escapeSlack(t.sources)}*\n${sources}` },
            { type: "mrkdwn", text: `*${escapeSlack(t.pages)}*\n${pages}` },
          ],
        });
      } else if (sources || pages) {
        blocks.push({
          type: "section",
          text: {
            type: "mrkdwn",
            text: sources
              ? `*${escapeSlack(t.sources)}*\n${sources}`
              : `*${escapeSlack(t.pages)}*\n${pages}`,
          },
        });
      }
      if (site.seo) {
        blocks.push({
          type: "context",
          elements: [
            {
              type: "mrkdwn",
              text: `Search Console · ${escapeSlack(site.seo.date)} (${escapeSlack(site.seo.timezone)}) · ${escapeSlack(t.clicks)}: *${escapeSlack(formatValue("clicks", site.seo.data.summary.clicks, t))}* · ${escapeSlack(t.impressions)}: *${escapeSlack(formatValue("impressions", site.seo.data.summary.impressions, t))}*`,
            },
          ],
        });
      }
    });
    if (sites.length > shown.length) {
      blocks.push({
        type: "context",
        elements: [
          {
            type: "mrkdwn",
            text: escapeSlack(e.moreSites(sites.length - shown.length)),
          },
        ],
      });
    }
    if (url) {
      blocks.push({
        type: "context",
        elements: [
          {
            type: "mrkdwn",
            text: `<${url}|${escapeSlack(sites.length > 1 ? t.settings : t.dashboard)} ↗>`,
          },
        ],
      });
    }
    return {
      text: cutText(`${headerTitle}\n${message.text}`, 3000),
      blocks: blocks.slice(0, 50),
    };
  }

  if (data.alert && sites.length) {
    const alert = data.alert;
    const kind = data.kind ?? "threshold";
    const isChange = kind === "change";
    const vsLabel = kind === "anomaly" ? e.vsExpected : e.previousWindow;
    const cleanTitle = alert.recovered
      ? message.title.replace(/^(Recovered: |已恢复：)/, "")
      : message.title;
    const badge = alert.recovered
      ? `✅ ${e.recovered}`
      : `🚨 ${e.triggered}`;
    const condition = alertConditionText(alert, kind, t, e);
    blocks.push({
      type: "header",
      text: {
        type: "plain_text",
        text: cutText(`${badge}: ${cleanTitle}`, 150),
        emoji: true,
      },
    });
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: `*${escapeSlack(e.status)}:* ${escapeSlack(badge)}\n${escapeSlack(condition)}`,
      },
    });
    const siteFields = sites.slice(0, 10).map((site) => {
      const current = formatValue(alert.metric, site.values[alert.metric], t);
      const judged = alert.values?.[site.siteId ?? ""];
      const change =
        isChange && typeof judged === "number"
          ? formatDelta({
              change: judged,
              unit:
                alert.metric === "bounce_rate"
                  ? "percentage_points"
                  : undefined,
            })
          : formatDelta(siteDelta(site, alert.metric));
      const detail = isChange
        ? `*${escapeSlack(change)}* (${escapeSlack(vsLabel)} · ${escapeSlack(current)})`
        : `*${escapeSlack(current)}* (${escapeSlack(change)} ${escapeSlack(vsLabel)})`;
      return {
        type: "mrkdwn",
        text: `*${escapeSlack(site.domain)}*\n${detail}`,
      };
    });
    blocks.push({ type: "section", fields: siteFields });
    if (url) {
      blocks.push({
        type: "context",
        elements: [
          {
            type: "mrkdwn",
            text: `<${url}|${escapeSlack(sites.length > 1 ? t.settings : t.dashboard)} ↗>`,
          },
        ],
      });
    }
    return {
      text: cutText(`${badge}: ${cleanTitle} — ${condition}`, 3000),
      blocks,
    };
  }

  blocks.push({
    type: "header",
    text: { type: "plain_text", text: cutText(message.title, 150), emoji: true },
  });
  blocks.push({
    type: "section",
    text: { type: "mrkdwn", text: cutText(escapeSlack(message.text), 2900) },
  });
  if (url) {
    blocks.push({
      type: "context",
      elements: [{ type: "mrkdwn", text: `<${url}|${escapeSlack(t.settings)} ↗>` }],
    });
  }
  return {
    text: cutText(`${message.title}\n${message.text}`, 3000),
    blocks,
  };
}

export type DiscordEmbed = {
  title?: string;
  description?: string;
  url?: string;
  color: number;
  fields?: { name: string; value: string; inline?: boolean }[];
  timestamp?: string;
  footer?: { text: string };
};

function embedChars(embed: DiscordEmbed): number {
  return (
    (embed.title?.length ?? 0) +
    (embed.description?.length ?? 0) +
    (embed.footer?.text.length ?? 0) +
    (embed.fields?.reduce((n, f) => n + f.name.length + f.value.length, 0) ?? 0)
  );
}

/** Build a Discord Webhook Embeds payload with color-coded reports, alerts, and structured fields. */
export function renderDiscordPayload(message: NotificationMessage): {
  embeds: DiscordEmbed[];
} {
  const data = (message.data ?? {}) as StructuredReportData;
  const language: "en" | "zh" = data.language === "zh" ? "zh" : "en";
  const t = reportCopy[language],
    e = extraCopy[language];
  const url = safeHttpUrl(message.reportUrl) || undefined;
  const timestamp = Number.isFinite(message.observedAt)
    ? new Date(message.observedAt).toISOString()
    : undefined;
  const sites = data.sites ?? [];

  if (sites.length && isSummaryKind(data.kind)) {
    const kind = data.kind!;
    const { period, compare } = reportLabels(kind, language);
    const metrics = selectedMetrics(data, sites);
    const embeds: DiscordEmbed[] = [];
    let totalChars = 0;

    for (const site of sites.slice(0, 10)) {
      const fields: { name: string; value: string; inline?: boolean }[] =
        metrics.slice(0, 18).map((metric) => {
          const label = t[metric as keyof ReportCopy] ?? metric;
          const val = formatValue(metric, site.values[metric], t);
          const chg = formatDelta(siteDelta(site, metric));
          return {
            name: cutText(label, 256),
            value: cutText(`**${val}** (${chg})`, 1024),
            inline: true,
          };
        });
      const sources = formatDiscordRankingLines(site.topSources, t.direct, t);
      if (sources) {
        fields.push({
          name: cutText(t.sources, 256),
          value: cutText(sources, 1024),
          inline: true,
        });
      }
      const pages = formatDiscordRankingLines(site.topPages, t.direct, t);
      if (pages) {
        fields.push({
          name: cutText(t.pages, 256),
          value: cutText(pages, 1024),
          inline: true,
        });
      }
      if (site.seo) {
        fields.push({
          name: "Search Console",
          value: cutText(
            `${site.seo.date} (${site.seo.timezone}) · ${t.clicks}: **${formatValue("clicks", site.seo.data.summary.clicks, t)}** · ${t.impressions}: **${formatValue("impressions", site.seo.data.summary.impressions, t)}**`,
            1024,
          ),
          inline: false,
        });
      }
      const embed: DiscordEmbed = {
        title: cutText(`${site.domain} · ${period}`, 256),
        ...(url ? { url } : {}),
        color: DISCORD_COLOR_REPORT,
        description: cutText(
          `${reportPeriodText(site, kind, language)} · ${site.timezone} · ${compare}`,
          4096,
        ),
        fields: fields.slice(0, 25),
        ...(timestamp ? { timestamp } : {}),
        footer: { text: "Evumi Analytics" },
      };
      const size = embedChars(embed);
      if (embeds.length > 0 && totalChars + size > 5800) break;
      embeds.push(embed);
      totalChars += size;
    }
    return { embeds };
  }

  if (data.alert && sites.length) {
    const alert = data.alert;
    const kind = data.kind ?? "threshold";
    const isChange = kind === "change";
    const vsLabel = kind === "anomaly" ? e.vsExpected : e.previousWindow;
    const cleanTitle = alert.recovered
      ? message.title.replace(/^(Recovered: |已恢复：)/, "")
      : message.title;
    const badge = alert.recovered
      ? `✅ ${e.recovered}`
      : `🚨 ${e.triggered}`;
    const color = alert.recovered
      ? DISCORD_COLOR_RECOVERED
      : isChange
        ? DISCORD_COLOR_ALERT_AMBER
        : DISCORD_COLOR_ALERT_RED;
    const condition = alertConditionText(alert, kind, t, e);
    const fields = sites.slice(0, 25).map((site) => {
      const current = formatValue(alert.metric, site.values[alert.metric], t);
      const judged = alert.values?.[site.siteId ?? ""];
      const change =
        isChange && typeof judged === "number"
          ? formatDelta({
              change: judged,
              unit:
                alert.metric === "bounce_rate"
                  ? "percentage_points"
                  : undefined,
            })
          : formatDelta(siteDelta(site, alert.metric));
      return {
        name: cutText(site.domain, 256),
        value: cutText(
          isChange
            ? `**${change}** (${vsLabel} · ${current})`
            : `**${current}** (${change} ${vsLabel})`,
          1024,
        ),
        inline: true,
      };
    });
    return {
      embeds: [
        {
          title: cutText(`${badge}: ${cleanTitle}`, 256),
          ...(url ? { url } : {}),
          color,
          description: cutText(`**${e.status}:** ${badge}\n${condition}`, 4096),
          fields,
          ...(timestamp ? { timestamp } : {}),
          footer: { text: "Evumi Analytics" },
        },
      ],
    };
  }

  return {
    embeds: [
      {
        title: cutText(message.title, 256),
        ...(url ? { url } : {}),
        color: DISCORD_COLOR_REPORT,
        description: cutText(message.text, 4000),
        ...(timestamp ? { timestamp } : {}),
        footer: { text: "Evumi Analytics" },
      },
    ],
  };
}

export type ProviderOutcome = {
  status: "accepted" | "failed" | "retrying" | "ambiguous";
  code?: string;
  retryAfterMs?: number;
  receipt?: {
    provider: NotificationProvider;
    acceptedAt: number;
    messageId?: string;
  };
};
export function webhookHeaders(
  secret: string,
  id: string,
  timestamp: string,
  body: string,
) {
  return {
    "webhook-id": id,
    "webhook-timestamp": timestamp,
    "webhook-signature":
      "v1," +
      createHmac("sha256", Buffer.from(secret.slice(6), "base64"))
        .update(`${id}.${timestamp}.${body}`)
        .digest("base64"),
  };
}
function classifyTransportError(error: unknown): ProviderOutcome {
  return {
    status:
      error instanceof NotificationTransportError && error.ambiguous
        ? "ambiguous"
        : error instanceof NotificationTransportError &&
            [
              "destination_blocked",
              "destination_changed",
              "payload_too_large",
            ].includes(error.code)
          ? "failed"
          : "retrying",
    code:
      error instanceof NotificationTransportError
        ? error.code
        : "transport_failed",
  };
}
export async function sendNotification(
  provider: NotificationProvider,
  parameters: ProviderParameters,
  message: NotificationMessage,
  id: string,
  transport: NotificationTransport = safeNotificationPost,
  now = Date.now(),
): Promise<ProviderOutcome> {
  const p = validProviderParameters(provider, parameters),
    timestamp = String(Math.floor(now / 1000));
  let url = "",
    payload: unknown,
    headers: Record<string, string> = {};
  const text = [message.title, message.text, message.reportUrl].join("\n");
  let response: ProviderResponse;
  if (provider === "honk") {
    // Honk replaces a message with the same id, so a retried delivery never adds a duplicate.
    // Route @evumi/honk through Evumi's pinned public-only transport so SSRF protections stay intact,
    // while optionally sealing content end-to-end with AES-256-GCM when encryptionKey is configured.
    const card = renderHonkCard(message),
      data = (message.data ?? {}) as { alert?: { recovered?: boolean } };
    let capturedResponse: ProviderResponse | undefined;
    let transportError: unknown;
    try {
      const honk = new Honk({
        url: new URL(String(p.serverUrl)).origin,
        token: String(p.token),
        ...(p.encryptionKey ? { key: String(p.encryptionKey) } : {}),
        retries: 0,
        fetch: (async (input, init) => {
          try {
            capturedResponse = await transport(
              String(input),
              typeof init?.body === "string" ? init.body : "",
              headers,
            );
          } catch (error) {
            transportError = error;
            throw error;
          }
          return new Response(capturedResponse.body, {
            status: capturedResponse.status,
            headers: capturedResponse.retryAfter
              ? { "retry-after": capturedResponse.retryAfter }
              : undefined,
          });
        }) as typeof fetch,
      });
      await honk.send({
        title: card.title,
        body: card.body,
        ...(card.html ? { html: card.html } : {}),
        ...(data.alert && !data.alert.recovered
          ? { level: "timeSensitive" }
          : {}),
        id: `evumi-${createHash("sha256").update(id).digest("hex").slice(0, 40)}`,
        ...(message.reportUrl.startsWith("https://")
          ? { url: message.reportUrl }
          : {}),
      });
    } catch (error) {
      if (!capturedResponse) {
        if (transportError !== undefined)
          return classifyTransportError(transportError);
        return classifyTransportError(error);
      }
    }
    if (!capturedResponse) return { status: "failed", code: "invalid_credentials" };
    response = capturedResponse;
  } else {
    if (provider === "telegram") {
      url = `${new URL(String(p.serverUrl)).origin}/bot${p.token}/sendMessage`;
      payload = {
        chat_id: p.chatId,
        text: text.slice(0, 4000),
        ...(p.threadId ? { message_thread_id: p.threadId } : {}),
        link_preview_options: { is_disabled: true },
      };
    } else if (provider === "feishu") {
      url = String(p.url);
      payload = {
        msg_type: "text",
        content: { text: text.slice(0, 8000) },
        ...(p.signingSecret
          ? {
              timestamp,
              sign: createHmac("sha256", `${timestamp}\n${p.signingSecret}`)
                .update("")
                .digest("base64"),
            }
          : {}),
      };
    } else if (provider === "bark") {
      url = new URL("/push", String(p.serverUrl)).href;
      payload = {
        device_key: p.deviceKey,
        title: message.title.slice(0, 200),
        body: message.text.slice(0, 4000),
        url: message.reportUrl,
        ...(p.group ? { group: p.group } : {}),
      };
    } else if (provider === "slack") {
      url = String(p.url);
      payload = renderSlackPayload(message);
    } else if (provider === "discord") {
      url = String(p.url);
      payload = renderDiscordPayload(message);
    } else {
      url = String(p.url);
      payload = {
        id,
        type: "analytics.report",
        timestamp: new Date(message.observedAt).toISOString(),
        ...message,
      };
      if (p.bearerToken) headers.authorization = `Bearer ${p.bearerToken}`;
    }
    const body = JSON.stringify(payload);
    if (provider === "webhook")
      headers = {
        ...headers,
        ...webhookHeaders(String(p.signingSecret), id, timestamp, body),
      };
    try {
      response = await transport(url, body, headers);
    } catch (error) {
      return classifyTransportError(error);
    }
  }
  let data: any;
  try {
    data = JSON.parse(response.body);
  } catch {
    data = null;
  }
  const retryHeader = response.retryAfter;
  const retryMs = retryHeader
    ? /^\d+(\.\d+)?$/.test(retryHeader)
      ? Number(retryHeader) * 1000
      : Date.parse(retryHeader) - now
    : 0;
  const retryAfterMs = Math.min(
    3600000,
    Math.max(
      0,
      Number.isFinite(retryMs) ? retryMs : 0,
      Number(data?.parameters?.retry_after || 0) * 1000,
      Number(data?.retry_after || 0) * 1000,
    ),
  );
  const code =
    provider === "telegram" || provider === "honk"
      ? data?.error_code
      : provider === "feishu"
        ? (data?.code ?? data?.StatusCode)
        : provider === "bark"
          ? data?.code
          : undefined;
  if (
    response.status === 429 ||
    code === 429 ||
    (provider === "feishu" && [11232, 11233, 99991400].includes(code))
  )
    return { status: "retrying", code: "provider_rate_limited", retryAfterMs };
  // A gateway timeout after the body was written may hide an accepted message. Webhooks dedupe
  // by delivery id and Honk replaces a message with the same id, so those two retry safely.
  if (
    provider !== "webhook" &&
    provider !== "honk" &&
    [502, 504].includes(response.status)
  )
    return { status: "ambiguous", code: "provider_gateway_uncertain" };
  if (
    response.status >= 500 ||
    (typeof code === "number" && code >= 500 && code < 600)
  )
    return { status: "retrying", code: "provider_unavailable", retryAfterMs };
  // Bark echoes the supplied key in this error. Return only a safe, actionable
  // code; never retain the provider message or infer key validity from its length.
  if (
    provider === "bark" &&
    response.status === 400 &&
    code === 400 &&
    typeof data?.message === "string" &&
    data.message.startsWith("failed to get device token:")
  )
    return { status: "failed", code: "bark_device_key_unknown" };
  if (response.status < 200 || response.status >= 300)
    return {
      status: "failed",
      code:
        response.status >= 300 && response.status < 400
          ? "redirect_rejected"
          : response.status === 401 || response.status === 403
            ? "invalid_credentials"
            : "provider_rejected",
    };
  if (provider === "slack") {
    if (response.body.trim() === "ok" || data?.ok === true) {
      return { status: "accepted", receipt: { provider, acceptedAt: now } };
    }
    return { status: "failed", code: "provider_business_error" };
  }
  if (provider === "discord") {
    return {
      status: "accepted",
      receipt: {
        provider,
        acceptedAt: now,
        ...(typeof data?.id === "string" && /^\d{1,32}$/.test(data.id)
          ? { messageId: data.id }
          : {}),
      },
    };
  }
  if (provider !== "webhook" && !data)
    return { status: "ambiguous", code: "invalid_provider_receipt" };
  const success =
    provider === "webhook" ||
    ((provider === "telegram" || provider === "honk") && data.ok === true) ||
    (provider === "feishu" && code === 0) ||
    (provider === "bark" && code === 200);
  if (!success) return { status: "failed", code: "provider_business_error" };
  return {
    status: "accepted",
    receipt: {
      provider,
      acceptedAt: now,
      ...(provider === "telegram" &&
      Number.isSafeInteger(data.result?.message_id)
        ? { messageId: String(data.result.message_id) }
        : {}),
      // Honk message ids are integers or short opaque strings.
      ...(provider === "honk" &&
      (Number.isSafeInteger(data.result?.message_id) ||
        (typeof data.result?.message_id === "string" &&
          /^[A-Za-z0-9_-]{1,128}$/.test(data.result.message_id)))
        ? { messageId: String(data.result.message_id) }
        : {}),
    },
  };
}
