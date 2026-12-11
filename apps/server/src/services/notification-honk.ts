import { deflateSync } from "node:zlib";
import type { NotificationMessage } from "@evumi/shared";
import {
  copy,
  delta,
  escapeHtml,
  formatDelta,
  formatValue,
  periodLabel,
  scopeValue,
  type Copy,
  type Ranked,
  type ReportData,
  type SiteReport,
} from "./notification-email";

/**
 * Honk card (profile v1) for a persisted notification snapshot. The layout follows
 * the email report: flat sections, a large lead number, an indigo line trend and
 * label/value metrics, with no boxes or shadows. Colors other than the chart come
 * from the app theme (`--tg-theme-*`), so dark mode follows the phone.
 *
 * Charts are inline SVG: the gateway rejects SVG data-URI images and a PNG does not
 * fit the 4 KB budget. Apps that do not draw SVG skip it, so a chart never reserves
 * space of its own and the numbers around it stand alone.
 */

/** Honk limits: raw HTML and its zlib (level 9) size. */
export const HONK_MAX_RAW_BYTES = 32 * 1024;
export const HONK_MAX_COMPRESSED_BYTES = 4 * 1024;

type AlertData = {
  metric: string;
  operator: "above" | "below";
  threshold: number;
  windowMinutes: number;
  recovered: boolean;
  /** Anomaly rules: the sentence(s) with observed value, expected range, baseline and sensitivity. */
  summary?: string;
  /** Per site, the value the rule was judged on (a change in % or pp for change rules). */
  values?: Record<string, number>;
};
type HonkData = ReportData & { alert?: AlertData };

const honkCopy = {
  en: {
    threshold: "Threshold alert",
    change: "Change alert",
    event: "Event alert",
    anomaly: "Anomaly alert",
    triggered: "Triggered",
    recovered: "Recovered",
    above: "above",
    below: "below",
    changeAbove: "change above",
    changeBelow: "change below",
    window: (minutes: number) =>
      minutes % 60 ? `last ${minutes} min` : `last ${minutes / 60} h`,
    previousWindow: "vs previous window",
    vsExpected: "vs expected",
    test: "Test",
    moreSites: (n: number) => `+${n} more sites`,
  },
  zh: {
    threshold: "阈值告警",
    change: "变化告警",
    event: "事件告警",
    anomaly: "异常告警",
    triggered: "已触发",
    recovered: "已恢复",
    above: "高于",
    below: "低于",
    changeAbove: "变化高于",
    changeBelow: "变化低于",
    window: (minutes: number) =>
      minutes % 60 ? `最近 ${minutes} 分钟` : `最近 ${minutes / 60} 小时`,
    previousWindow: "较上一窗口",
    vsExpected: "较预期",
    test: "测试",
    moreSites: (n: number) => `另有 ${n} 个站点`,
  },
};

// Theme colors. Status hues appear only as a dot on a translucent tint.
const TEXT = "color:var(--tg-theme-text-color)";
const HINT = "color:var(--tg-theme-hint-color)";
const LINK = "color:var(--tg-theme-link-color)";
const RULE =
  '<div style="height:1px;background:var(--tg-theme-section-separator-color)"></div>';
const INDIGO = "#6366f1";
const TONES = {
  danger: ["#FF3B30", "rgba(255,59,48,0.14)"],
  success: ["#34C759", "rgba(52,199,89,0.16)"],
  info: ["#6366f1", "rgba(99,102,241,0.14)"],
} as const;

/** Card text is escaped with the email helper, which also encodes braces so report
 * text (paths, sources, site names) can never form a `{{key}}` placeholder. */
export const escapeCard = escapeHtml;
/** Cut by code point, never inside a surrogate pair. */
const cut = (value: string, max: number) => [...value].slice(0, max).join("");
/** Long names are cut on the server: the client has no reliable ellipsis. */
const clip = (value: string, max: number) =>
  [...value].length > max ? `${[...value].slice(0, max - 1).join("")}…` : value;
const span = (style: string, content: string) =>
  `<span style="${style}">${content}</span>`;
const column = (gap: number, content: string, extra = "") =>
  `<div style="display:flex;flex-direction:column;gap:${gap}px${extra}">${content}</div>`;
const row = (content: string, extra = "") =>
  `<div style="display:flex;justify-content:space-between;align-items:baseline;gap:12px${extra}">${content}</div>`;

/** Zero-based ceiling on a round step, as the email chart scale uses. */
function ceiling(max: number) {
  const step = 10 ** Math.floor(Math.log10(Math.max(max, 1)));
  return Math.ceil(Math.max(max, 1) / step) * step;
}

/** Inline SVG line chart: gridlines at 0, half and the ceiling, a translucent area
 * and a 2px indigo line. Integer coordinates keep it small. */
export function honkLineSvg(values: number[], width: number, height: number, label = "") {
  if (!values.length) return "";
  const top = ceiling(Math.max(...values)),
    pad = 2,
    plot = height - pad * 2;
  const points = values.map((value, i) => [
    values.length === 1
      ? 0
      : Math.round((i * width) / (values.length - 1)),
    Math.round(pad + plot - (Math.max(0, value) / top) * plot),
  ]);
  if (points.length === 1) points.push([width, points[0]![1]!]);
  const line = points.map(([x, y], i) => `${i ? "L" : "M"}${x} ${y}`).join("");
  const grid = [pad, pad + plot / 2, pad + plot]
    .map(
      (y) =>
        `<path d="M0 ${Math.round(y)}H${width}" stroke="#8e8e93" stroke-opacity="0.3" stroke-width="1"/>`,
    )
    .join("");
  return (
    `<svg viewBox="0 0 ${width} ${height}" width="100%" height="${height}" preserveAspectRatio="none">` +
    // Accessible name for VoiceOver/TalkBack.
    (label ? `<title>${escapeCard(label)}</title>` : "") +
    grid +
    `<path d="${line}L${width} ${pad + plot}L0 ${pad + plot}Z" fill="${INDIGO}" fill-opacity="0.1"/>` +
    `<path d="${line}" fill="none" stroke="${INDIGO}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>` +
    "</svg>"
  );
}

type Budget = {
  /** How many sites draw a trend. */
  charts: number;
  rankings: boolean;
  context: boolean;
};

function header(right: string) {
  return row(
    span(
      "font-size:13px;font-weight:600",
      `Evumi ${span(`font-weight:400;${HINT}`, "Analytics")}`,
    ) + (right ? span(`font-size:12px;${HINT};text-align:right`, escapeCard(right)) : ""),
  );
}

function title(main: string, sub?: string) {
  return column(
    2,
    span(
      `font-size:22px;font-weight:600;letter-spacing:-0.4px;word-break:break-all;${TEXT}`,
      escapeCard(main),
    ) + (sub ? span(`font-size:12px;${HINT}`, escapeCard(sub)) : ""),
  );
}

function deltaLine(site: SiteReport, metric: string, compare?: string) {
  return (
    `<div style="font-size:12px">` +
    span(TEXT, escapeCard(formatDelta(delta(site, metric)))) +
    (compare ? span(HINT, ` ${escapeCard(compare)}`) : "") +
    "</div>"
  );
}

function hero(site: SiteReport, metric: string, t: Copy, compare: string) {
  const value = formatValue(metric, site.values[metric], t);
  const size = value.length > 9 ? 30 : value.length > 6 ? 38 : 46;
  return column(
    4,
    span(`font-size:13px;${HINT}`, escapeCard(t[metric as keyof Copy] ?? metric)) +
      span(
        `font-size:${size}px;font-weight:600;letter-spacing:-1.2px;line-height:1.1;${TEXT}`,
        escapeCard(value),
      ) +
      deltaLine(site, metric, compare),
  );
}

/** Supporting metrics, two per row. Cells show only the change: the card states
 * the comparison once (under the hero, or as the grid's caption). */
function metricGrid(site: SiteReport, metrics: string[], t: Copy, caption?: string) {
  const rows: string[] = [];
  for (let i = 0; i < metrics.length; i += 2) {
    const pair = metrics.slice(i, i + 2);
    rows.push(
      `<div style="display:flex;gap:16px">` +
        pair
          .map((metric) => {
            const value = formatValue(metric, site.values[metric], t);
            return column(
              2,
              span(`font-size:12px;${HINT}`, escapeCard(t[metric as keyof Copy] ?? metric)) +
                span(
                  `font-size:${value.length > 9 ? 17 : 22}px;font-weight:600;letter-spacing:-0.5px;${TEXT}`,
                  escapeCard(value),
                ) +
                deltaLine(site, metric),
              ";flex:1;min-width:0",
            );
          })
          .join("") +
        (pair.length === 1 ? '<div style="flex:1"></div>' : "") +
        "</div>",
    );
  }
  return column(
    16,
    (caption ? span(`font-size:12px;${HINT}`, escapeCard(caption)) : "") + rows.join(""),
  );
}

function bucketLabel(label: string, kind: string) {
  return kind === "weekly"
    ? label.slice(5, 10).replace("-", "/")
    : label.slice(11, 16) || label;
}

/** The trend as inline SVG plus one caption. The caption is a complete statement
 * (range and peak), so an app that skips SVG shows a fact, not an orphaned axis. */
function chart(site: SiteReport, t: Copy, kind: string, size: "large" | "medium" | "small") {
  const series = site.series;
  if (!series?.length) return "";
  const values = series.map((p) => p.visitors),
    max = Math.max(...values),
    peak = series[values.indexOf(max)]!;
  const height = size === "large" ? 140 : size === "medium" ? 112 : 56;
  const range = `${bucketLabel(series[0]!.label, kind)}–${bucketLabel(series.at(-1)!.label, kind)}`;
  const zh = t === copy.zh,
    paren = (v: string) => (zh ? `（${v}）` : ` (${v})`);
  const caption = [
    ...(size === "small" ? [] : [kind === "weekly" ? t.dailyBuckets : t.hourly]),
    range,
    `${t.peak} ${max.toLocaleString("en-US")}${paren(bucketLabel(peak.label, kind))}`,
  ].join(" · ");
  return column(
    6,
    honkLineSvg(values, 320, height, `${t.trend} · ${caption}`) +
      span(`font-size:12px;${HINT}`, escapeCard(caption)),
  );
}

function ranking(heading: string, result: Ranked | undefined, t: Copy) {
  if (!result?.results.length) return "";
  return column(
    2,
    span(`font-size:13px;font-weight:600;padding-bottom:4px;${TEXT}`, escapeCard(heading)) +
      result.results
        .slice(0, 5)
        .map(
          (r, i) =>
            `<div style="display:flex;align-items:center;gap:8px;min-height:30px">` +
            span(`font-size:12px;width:14px;${HINT}`, String(i + 1)) +
            span(
              `font-size:14px;flex:1;min-width:0;overflow:hidden;white-space:nowrap;${TEXT}`,
              escapeCard(clip(String(r.dimensions[0] || t.direct), 34)),
            ) +
            span(
              `font-size:14px;font-weight:500;${TEXT}`,
              escapeCard(
                typeof r.metrics[0] === "number"
                  ? r.metrics[0].toLocaleString("en-US")
                  : t.unavailable,
              ),
            ) +
            "</div>",
        )
        .join(""),
  );
}

function link(message: NotificationMessage, label: string) {
  return message.reportUrl.startsWith("https://")
    ? `<a href="${escapeCard(message.reportUrl)}" style="font-size:14px;font-weight:600;text-decoration:none;${LINK}">${escapeCard(label)} ↗</a>`
    : "";
}

function context(data: HonkData, t: Copy) {
  const rows = (
    [
      ["filters", data.filters],
      ["goal", data.goals],
    ] as const
  ).filter(([, value]) => value?.length);
  if (!rows.length) return "";
  return column(
    4,
    span(`font-size:13px;font-weight:600;${TEXT}`, escapeCard(t.context)) +
      rows
        .map(([key, value]) =>
          span(
            `font-size:12px;word-break:break-all;${HINT}`,
            escapeCard(clip(`${t[key]}: ${scopeValue(value)}`, 160)),
          ),
        )
        .join(""),
  );
}

function seo(site: SiteReport, t: Copy, many: boolean) {
  const s = site.seo;
  if (!s) return "";
  return column(
    4,
    span(
      `font-size:13px;font-weight:600;${TEXT}`,
      `Search Console${many ? ` · ${escapeCard(site.domain)}` : ""}`,
    ) +
      span(`font-size:12px;${HINT}`, `${escapeCard(s.date)} · ${escapeCard(s.timezone)}`) +
      `<div style="font-size:13px">` +
      span(HINT, `${escapeCard(t.clicks)} `) +
      span(`font-weight:600;${TEXT}`, escapeCard(formatValue("clicks", s.data.summary.clicks, t))) +
      span(HINT, ` · ${escapeCard(t.impressions)} `) +
      span(`font-weight:600;${TEXT}`, escapeCard(formatValue("impressions", s.data.summary.impressions, t))) +
      "</div>",
  );
}

function card(blocks: string[]) {
  return `<div style="padding:16px;display:flex;flex-direction:column;gap:18px;font-size:14px;line-height:1.4;${TEXT}">${blocks.filter(Boolean).join("")}</div>`;
}

function reportCard(message: NotificationMessage, data: HonkData, budget: Budget) {
  const language = data.language === "zh" ? "zh" : "en",
    t = copy[language],
    sites = data.sites!,
    kind = data.kind!,
    period = kind === "weekly" ? t.weekly : t.daily,
    compare = kind === "weekly" ? t.previousWeek : t.previousDay;
  const template =
    data.template === "trend" || data.template === "sites" ? data.template : "overview";
  const canonical = ["visitors", "pageviews", "visits", "views_per_visit", "visit_duration", "bounce_rate"];
  const metrics = [
    ...new Set(
      data.metrics ??
        canonical.filter((metric) => sites.some((site) => Object.hasOwn(site.values, metric))),
    ),
  ];
  const many = sites.length > 1,
    first = sites[0]!;
  const label = `${period} / ${template === "trend" ? t.trendTemplate : template === "sites" ? t.sitesTemplate : t.overview}`;
  const blocks = [
    header(label),
    template === "sites" || many
      ? title(message.title)
      : title(first.domain, `${periodLabel(first, kind, language)} · ${first.timezone}`),
  ];
  sites.forEach((site, index) => {
    const drawChart = index < budget.charts;
    const identity =
      many || template === "sites"
        ? column(
            2,
            span(`font-size:16px;font-weight:600;word-break:break-all;${TEXT}`, escapeCard(site.domain)) +
              span(`font-size:12px;${HINT}`, escapeCard(`${periodLabel(site, kind, language)} · ${site.timezone}`)),
          )
        : "";
    if (index) blocks.push(RULE);
    if (template === "sites") {
      blocks.push(
        column(
          14,
          identity +
            metricGrid(site, metrics, t, index ? undefined : compare) +
            (drawChart ? chart(site, t, kind, "small") : ""),
        ),
      );
      return;
    }
    if (template === "trend") {
      const rankings = budget.rankings
        ? [ranking(t.sources, site.topSources, t), ranking(t.pages, site.topPages, t)].filter(Boolean)
        : [];
      blocks.push(
        identity,
        drawChart ? chart(site, t, kind, "large") : "",
        metricGrid(site, metrics, t, index ? undefined : compare),
        ...rankings.flatMap((r) => [RULE, r]),
      );
      return;
    }
    const [lead, ...supporting] = metrics;
    blocks.push(
      identity,
      lead ? hero(site, lead, t, compare) : "",
      drawChart ? chart(site, t, kind, "medium") : "",
      ...(supporting.length ? [RULE, metricGrid(site, supporting, t)] : []),
    );
  });
  if (budget.context) {
    const scope = context(data, t);
    if (scope) blocks.push(RULE, scope);
    for (const site of sites) {
      const block = seo(site, t, many);
      if (block) blocks.push(RULE, block);
    }
  }
  const action = link(message, many ? t.settings : t.dashboard);
  if (action) blocks.push(RULE, action);
  return card(blocks);
}

function badge(tone: keyof typeof TONES, text: string) {
  const [dot, tint] = TONES[tone];
  return (
    `<div style="display:flex">` +
    `<span style="display:inline-flex;align-items:center;gap:6px;padding:3px 10px;border-radius:999px;background:${tint};font-size:12px;font-weight:600;${TEXT}">` +
    `<span style="width:6px;height:6px;border-radius:3px;background:${dot}"></span>${escapeCard(text)}</span></div>`
  );
}

function alertCard(message: NotificationMessage, data: HonkData, alert: AlertData) {
  const language = data.language === "zh" ? "zh" : "en",
    t = copy[language],
    h = honkCopy[language],
    kind = data.kind as "threshold" | "change" | "event" | "anomaly";
  const metricName = t[alert.metric as keyof Copy] ?? alert.metric;
  const isChange = kind === "change";
  const thresholdText = isChange
    ? formatDelta({
        change: alert.threshold,
        unit: alert.metric === "bounce_rate" ? "percentage_points" : undefined,
      }).replace(/^\+/, "")
    : formatValue(alert.metric, alert.threshold, t);
  const vsLabel = kind === "anomaly" ? h.vsExpected : h.previousWindow;
  const condition = alert.summary ?? `${metricName} ${
    isChange
      ? alert.operator === "above" ? h.changeAbove : h.changeBelow
      : alert.operator === "above" ? h.above : h.below
  } ${thresholdText} · ${h.window(alert.windowMinutes)}`;
  const blocks = [
    header(h[kind] ?? kind),
    column(
      10,
      badge(alert.recovered ? "success" : "danger", alert.recovered ? h.recovered : h.triggered) +
        column(
          2,
          span(
            `font-size:20px;font-weight:600;letter-spacing:-0.3px;word-break:break-all;${TEXT}`,
            // The badge already says so; the banner title keeps the engine's prefix.
            escapeCard(
              alert.recovered
                ? message.title.replace(/^(Recovered: |已恢复：)/, "")
                : message.title,
            ),
          ) + span(`font-size:13px;${HINT}`, escapeCard(condition)),
        ),
    ),
  ];
  (data.sites ?? []).forEach((site, index) => {
    if (index) blocks.push(RULE);
    const current = formatValue(alert.metric, site.values[alert.metric], t);
    const judged = alert.values?.[site.siteId ?? ""];
    // Change rules may compare with a held baseline: show the change that was evaluated.
    const change =
      isChange && typeof judged === "number"
        ? formatDelta({
            change: judged,
            unit: alert.metric === "bounce_rate" ? "percentage_points" : undefined,
          })
        : formatDelta(delta(site, alert.metric));
    const big = isChange ? change : current;
    blocks.push(
      column(
        4,
        span(`font-size:15px;font-weight:600;word-break:break-all;${TEXT}`, escapeCard(site.domain)) +
          span(
            `font-size:${big.length > 9 ? 28 : 36}px;font-weight:600;letter-spacing:-1px;line-height:1.15;${TEXT}`,
            escapeCard(big),
          ) +
          `<div style="font-size:12px">` +
          (isChange
            ? span(HINT, `${escapeCard(vsLabel)} · ${escapeCard(metricName)} ${escapeCard(current)}`)
            : span(TEXT, escapeCard(change)) + span(HINT, ` ${escapeCard(vsLabel)}`)) +
          "</div>",
      ),
    );
  });
  const action = link(message, (data.sites?.length ?? 0) > 1 ? t.settings : t.dashboard);
  if (action) blocks.push(RULE, action);
  return card(blocks);
}

function plainCard(message: NotificationMessage, data: HonkData) {
  const language = data.language === "zh" ? "zh" : "en",
    t = copy[language];
  return card([
    header(data.test ? honkCopy[language].test : ""),
    column(
      6,
      span(`font-size:17px;font-weight:600;word-break:break-all;${TEXT}`, escapeCard(message.title)) +
        span(
          `font-size:14px;${HINT}`,
          escapeCard(clip(message.text, 1200)).replaceAll("\n", "<br>"),
        ),
    ),
    link(message, t.settings) ? RULE + link(message, t.settings) : "",
  ]);
}

function fits(html: string) {
  return (
    Buffer.byteLength(html) <= HONK_MAX_RAW_BYTES &&
    deflateSync(html, { level: 9 }).byteLength <= HONK_MAX_COMPRESSED_BYTES
  );
}

/** One line for the push banner when a card carries the details. */
function summary(message: NotificationMessage, data: HonkData) {
  const language = data.language === "zh" ? "zh" : "en",
    t = copy[language],
    sites = data.sites ?? [];
  const site = sites[0];
  if (!site) return message.text.split("\n")[0] || message.title;
  const metric = data.alert?.metric ?? data.metrics?.[0] ?? "visitors";
  const judged = data.kind === "change" ? data.alert?.values?.[site.siteId ?? ""] : undefined;
  const change =
    typeof judged === "number"
      ? formatDelta({ change: judged, unit: metric === "bounce_rate" ? "percentage_points" : undefined })
      : formatDelta(delta(site, metric));
  const parts = [
    site.domain,
    `${t[metric as keyof Copy] ?? metric} ${formatValue(metric, site.values[metric], t)} (${change})`,
  ];
  if (sites.length > 1) parts.push(honkCopy[language].moreSites(sites.length - 1));
  return parts.join(" · ");
}

export type HonkCard = { title: string; body: string; html: string | null };

/** The card, banner title and body for a notification. `html` is null when even
 * the smallest card exceeds Honk's limits; the body then carries the full text. */
export function renderHonkCard(message: NotificationMessage): HonkCard {
  const data = (message.data ?? {}) as HonkData;
  const report =
    !!data.sites?.length && (data.kind === "daily" || data.kind === "weekly");
  const alert = !report && data.alert && data.sites?.length ? data.alert : null;
  let html: string | null = null;
  if (report) {
    const count = data.sites!.length;
    // Shed detail until the card fits: later charts, rankings and scope, then all charts.
    for (const budget of [
      { charts: count, rankings: true, context: true },
      { charts: 1, rankings: true, context: true },
      { charts: 1, rankings: false, context: false },
      { charts: 0, rankings: false, context: false },
    ]) {
      const candidate = reportCard(message, data, budget);
      if (fits(candidate)) {
        html = candidate;
        break;
      }
    }
  } else {
    const candidate = alert ? alertCard(message, data, alert) : plainCard(message, data);
    html = fits(candidate) ? candidate : null;
  }
  let title = message.title;
  if (report) {
    const t = copy[data.language === "zh" ? "zh" : "en"];
    const many = data.sites!.length > 1 || data.template === "sites";
    title = `${many ? message.title : data.sites![0]!.domain} · ${data.kind === "weekly" ? t.weekly : t.daily}`;
  }
  const body = html
    ? summary(message, data)
    : [message.text, message.reportUrl].filter(Boolean).join("\n");
  return {
    title: cut(title, 256),
    body: cut(body || message.title, 4096),
    html,
  };
}
