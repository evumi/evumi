import {
  formatCurrencyAmount,
  type NotificationMessage,
  type NotificationReportTemplate,
  type RevenueMetricValue,
} from "@evumi/shared";
import { renderLineChartPng } from "./notification-email-chart";
import { notificationEmailLogo } from "./notification-email-brand";

// Render only the persisted snapshot. Charts are local PNG attachments, not remote
// requests or SVG markup (which common mail clients remove).
export type Delta = { change: number | null; unit?: string } | null | undefined;
export type Ranked = { results: { dimensions: unknown[]; metrics: unknown[] }[] } | null;
export type SiteReport = {
  siteId?: string;
  domain: string;
  timezone: string;
  start: number;
  end: number;
  values: Record<string, number | RevenueMetricValue | null>;
  comparison: { metrics: string[]; results: { deltas: Delta[] }[] };
  topSources?: Ranked;
  topPages?: Ranked;
  series?: { label: string; visitors: number }[];
  seo?: { date: string; timezone: string; data: { summary: { clicks?: number; impressions?: number; ctr?: number; position?: number } } };
};
export type ReportData = {
  sites?: SiteReport[];
  template?: NotificationReportTemplate;
  kind?: string;
  language?: "en" | "zh";
  metrics?: string[];
  filters?: unknown[];
  goals?: string[];
  test?: boolean;
};
export type NotificationEmailAttachment = { filename: string; content: Buffer; contentType: string; contentId: string };
const ink = "#18181b", muted = "#71717a", action = "#4f46e5", line = "#e4e4e7", page = "#fafafa";
const font = "-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC','Microsoft YaHei',Helvetica,Arial,sans-serif";
export const copy = {
  en: {
    visitors: "Unique visitors", visits: "Visits", pageviews: "Pageviews", bounce_rate: "Bounce rate", visit_duration: "Visit duration", views_per_visit: "Views per visit", events: "Events", total_revenue: "Total revenue", average_revenue: "Average revenue",
    daily: "Daily report", weekly: "Weekly report", previousDay: "vs previous day", previousWeek: "vs previous 7 days",
    trend: "Unique visitors", hourly: "By hour", dailyBuckets: "By day", peak: "Peak", bucketNote: "Visitors counted separately at each time point.", noTrend: "Trend unavailable in this snapshot.",
    sources: "Top sources", pages: "Top pages", direct: "Direct / None", sites: "Site performance", siteNote: "Sites count visitors separately; cross-site visitors are not combined. Each trend uses its own zero-based scale.",
    dashboard: "View dashboard", settings: "Notification settings", context: "Report scope", filters: "Filters", goal: "Goal", clicks: "Clicks", impressions: "Impressions",
    footer: "You receive this because a team notification rule sends to this address.", unavailable: "—",
    overview: "Overview", trendTemplate: "Trends", sitesTemplate: "Sites",
  },
  zh: {
    visitors: "独立访客", visits: "访问次数", pageviews: "页面浏览量", bounce_rate: "跳出率", visit_duration: "平均访问时长", views_per_visit: "每次访问页数", events: "事件", total_revenue: "总收入", average_revenue: "平均收入",
    daily: "日报", weekly: "周报", previousDay: "较前一天", previousWeek: "较前七天",
    trend: "独立访客趋势", hourly: "按小时", dailyBuckets: "按天", peak: "最高", bucketNote: "各时间点独立统计访客。", noTrend: "此快照暂无趋势数据。",
    sources: "主要来源", pages: "热门页面", direct: "直接访问", sites: "站点表现", siteNote: "各站点分别统计访客，不将跨站访问合并为独立人数。各趋势使用自己的零基线刻度。",
    dashboard: "查看统计", settings: "通知设置", context: "报告范围", filters: "筛选", goal: "目标", clicks: "点击次数", impressions: "展示次数",
    footer: "你收到这封邮件，是因为团队通知规则发送到了此地址。", unavailable: "—",
    overview: "简洁概览", trendTemplate: "趋势分析", sitesTemplate: "多站点汇总",
  },
};
export type Copy = typeof copy.en;
export function escapeHtml(value: unknown) {
  // Braces too: the same text feeds Honk cards, whose client fills {{key}} placeholders.
  return String(value).replace(/[&<>"'{}]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;", "{": "&#123;", "}": "&#125;" })[c]!);
}
export function formatValue(
  metric: string,
  value: number | RevenueMetricValue | null | undefined,
  t: Copy,
) {
  if (
    value &&
    typeof value === "object" &&
    typeof value.value === "number" &&
    Number.isFinite(value.value) &&
    typeof value.currency === "string"
  ) {
    return formatCurrencyAmount(value.value, value.currency);
  }
  if (value === null || value === undefined || typeof value !== "number" || !Number.isFinite(value))
    return t.unavailable;
  if (metric === "bounce_rate") return `${Math.round(value * 10) / 10}%`;
  if (metric === "visit_duration") {
    const seconds = Math.round(value), m = Math.floor(seconds / 60);
    return m ? `${m}m ${seconds % 60}s` : `${seconds}s`;
  }
  if (metric === "views_per_visit") return value.toFixed(2);
  return Math.round(value).toLocaleString("en-US");
}
export function formatDelta(value: Delta) {
  if (!value || value.change === null || !Number.isFinite(value.change)) return "—";
  return `${value.change > 0 ? "+" : value.change < 0 ? "−" : ""}${Math.abs(value.change).toFixed(1)}${value.unit === "percentage_points" ? " pp" : "%"}`;
}
function formatDate(at: number, timezone: string, language: "en" | "zh") {
  return new Intl.DateTimeFormat(language === "zh" ? "zh-CN" : "en-US", { timeZone: timezone, year: "numeric", month: language === "zh" ? "long" : "short", day: "numeric" }).format(at);
}
export function periodLabel(site: SiteReport, kind: string, language: "en" | "zh") {
  const start = formatDate(site.start, site.timezone, language);
  return kind === "weekly" ? `${start} – ${formatDate(site.end - 1, site.timezone, language)}` : start;
}
export function delta(site: SiteReport, metric: string) {
  return site.comparison.results[0]?.deltas[site.comparison.metrics.indexOf(metric)];
}
const text = (size: number, color = ink, weight = 400) => `font-family:${font};font-size:${size}px;line-height:1.45;color:${color};font-weight:${weight};`;
const table = (content: string, extra = "") => `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="table-layout:fixed;border-collapse:collapse;${extra}">${content}</table>`;
const separator = `<div style="border-top:1px solid ${line};height:0;line-height:0;font-size:0;margin:24px 0;">&nbsp;</div>`;
function metricCell(site: SiteReport, metric: string, t: Copy, compare: string, hero = false, showDelta = true) {
  const value = formatValue(metric, site.values[metric], t);
  // Large counts retain their exact value; reduce the headline size to keep it readable.
  const size = hero ? (value.length > 9 ? 32 : value.length > 6 ? 44 : 64) : value.length > 9 ? 18 : 26;
  return `<div data-metric="${escapeHtml(metric)}"><div style="${text(13, muted)}">${escapeHtml(t[metric as keyof Copy] ?? metric)}</div>
<div style="${text(size, ink, 600)}line-height:1.2;letter-spacing:${hero ? "-2" : "-0.7"}px;margin:${hero ? "12" : "9"}px 0 ${hero ? "12" : "6"}px;white-space:nowrap;">${escapeHtml(value)}</div>
${showDelta ? `<div style="${text(12, muted)}"><span style="color:${ink};white-space:nowrap;">${escapeHtml(formatDelta(delta(site, metric)))}</span><div>${escapeHtml(compare)}</div></div>` : ""}</div>`;
}
function metricGrid(site: SiteReport, metrics: string[], t: Copy, compare: string, columns = metrics.length, showDelta = true) {
  if (!metrics.length) return "";
  const rows: string[] = [];
  for (let i = 0; i < metrics.length; i += columns) {
    rows.push(`<tr class="metric-row">${metrics.slice(i, i + columns).map(metric => `<td class="metric-column" width="${100 / columns}%" valign="top" style="padding:0 12px 20px 0;">${metricCell(site, metric, t, compare, false, showDelta)}</td>`).join("")}</tr>`);
  }
  return table(rows.join(""));
}
function chart(site: SiteReport, t: Copy, kind: string, attachments: NotificationEmailAttachment[], variant: "overview" | "trend" | "sites") {
  const series = site.series;
  if (!series?.length) return `<div style="${text(12, muted)}padding:24px 0;">${escapeHtml(t.noTrend)}</div>`;
  const compact = variant === "sites", width = compact ? 220 : variant === "trend" ? 672 : 428, height = compact ? 88 : variant === "trend" ? 260 : 210;
  const contentId = `evumi-trend-${attachments.length + 1}`;
  attachments.push({ filename: `${contentId}.png`, content: renderLineChartPng(series.map(p => p.visitors), { width, height, compact }), contentType: "image/png", contentId });
  const bucketLabel = (label: string) => kind === "weekly" ? label.slice(5, 10).replace("-", "/") : label.slice(11, 16) || label;
  const max = Math.max(...series.map(p => p.visitors));
  const step = 10 ** Math.floor(Math.log10(Math.max(max, 1)));
  const ceiling = Math.ceil(Math.max(max, 1) / step) * step;
  const alt = `${site.domain} · ${t.trend} · ${t.peak} ${max.toLocaleString("en-US")}. ${series.map(p => `${bucketLabel(p.label)}: ${p.visitors}`).join("; ")}`;
  return `<div data-chart="${variant}">${table(`<tr><td style="${text(compact ? 12 : 14, compact ? muted : ink, 500)}padding-bottom:10px;">${escapeHtml(t.trend)}</td>${compact ? "" : `<td align="right" style="${text(12, muted)}padding-bottom:10px;">${escapeHtml(kind === "weekly" ? t.dailyBuckets : t.hourly)}</td>`}</tr>`)}
<img src="cid:${contentId}" width="${width}" height="${height}" alt="${escapeHtml(alt)}" style="display:block;border:0;width:100%;max-width:${width}px;height:auto;color:${muted};font-size:12px;">
${table(`<tr><td style="${text(12, muted)}padding-top:6px;">${escapeHtml(bucketLabel(series[0]!.label))}</td><td align="right" style="${text(12, muted)}padding-top:6px;">${escapeHtml(bucketLabel(series.at(-1)!.label))}</td></tr>`)}
<div style="${text(12, muted)}padding-top:8px;">${compact ? escapeHtml(t.bucketNote) : `0–${ceiling.toLocaleString("en-US")} · ${escapeHtml(t.peak)} ${max.toLocaleString("en-US")} · ${escapeHtml(t.bucketNote)}`}</div></div>`;
}
function ranking(title: string, result: Ranked | undefined, t: Copy) {
  if (!result?.results.length) return "";
  return `<div style="${text(14, ink, 600)}padding-bottom:12px;">${escapeHtml(title)}</div>${table(result.results.slice(0, 5).map((r, i) => `<tr><td width="24" style="${text(12, muted)}padding:10px 0;">${i + 1}</td><td style="${text(14)}padding:10px 8px 10px 0;overflow:hidden;"><div title="${escapeHtml(r.dimensions[0] || t.direct)}" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(r.dimensions[0] || t.direct)}</div></td><td align="right" width="64" style="${text(14)}padding:10px 0;white-space:nowrap;">${escapeHtml(formatValue("visitors", r.metrics[0] as number, t))}</td></tr>`).join(""))}`;
}
function siteHeading(site: SiteReport, kind: string, language: "en" | "zh") {
  return `<div style="${text(16, ink, 600)}padding-bottom:6px;overflow-wrap:anywhere;word-break:break-word;">${escapeHtml(site.domain)}</div><div style="${text(12, muted)}padding-bottom:20px;overflow-wrap:anywhere;">${escapeHtml(periodLabel(site, kind, language))} · ${escapeHtml(site.timezone)}</div>`;
}
function siteSection(site: SiteReport, template: NotificationReportTemplate, metrics: string[], t: Copy, compare: string, kind: string, attachments: NotificationEmailAttachment[]) {
  if (template === "trend") {
    const sources = ranking(t.sources, site.topSources, t), pages = ranking(t.pages, site.topPages, t);
    return `${chart(site, t, kind, attachments, "trend")}<div style="height:24px;"></div>${metricGrid(site, metrics, t, compare)}${sources || pages ? `${separator}${table(`<tr><td class="stack ranking-left" width="50%" valign="top" style="padding-right:24px;">${sources}</td><td class="stack ranking-right" width="50%" valign="top" style="padding-left:24px;">${pages}</td></tr>`)}` : ""}`;
  }
  const [lead, ...supporting] = metrics;
  return `${table(`<tr><td class="stack hero" width="34%" valign="top" style="padding:12px 24px 0 0;">${lead ? metricCell(site, lead, t, compare, true) : ""}</td><td class="stack" width="66%" valign="top">${chart(site, t, kind, attachments, "overview")}</td></tr>`)}${supporting.length ? `${separator}${metricGrid(site, supporting, t, compare)}` : ""}`;
}
function sitesSection(sites: SiteReport[], metrics: string[], t: Copy, compare: string, kind: string, language: "en" | "zh", attachments: NotificationEmailAttachment[]) {
  return `<div style="${text(14, ink, 500)}padding-bottom:4px;">${escapeHtml(t.sites)}</div>${sites.map((site, i) => `${i ? separator : '<div style="height:20px;"></div>'}${table(`<tr><td class="stack site-identity" width="28%" valign="top" style="padding-right:20px;">${siteHeading(site, kind, language)}${metrics[0] ? `<div style="${text(12, muted)}"><span style="color:${ink};">${escapeHtml(formatDelta(delta(site, metrics[0])))}</span> ${escapeHtml(t[metrics[0] as keyof Copy] ?? metrics[0])}<div>${escapeHtml(compare)}</div></div>` : ""}</td><td class="stack" width="40%" valign="top" style="padding-right:12px;">${metricGrid(site, metrics.slice(0, 2), t, compare, 2, false)}${metrics.slice(2).map(metric => `<div style="${text(12, muted)}padding-top:6px;">${escapeHtml(t[metric as keyof Copy] ?? metric)}: <span style="color:${ink};">${escapeHtml(formatValue(metric, site.values[metric], t))} (${escapeHtml(formatDelta(delta(site, metric)))})</span></div>`).join("")}</td><td class="stack" width="32%" valign="top">${chart(site, t, kind, attachments, "sites")}</td></tr>`)}`).join("")}<div style="${text(12, muted)}padding-top:12px;">${escapeHtml(t.siteNote)}</div>`;
}
export function scopeValue(value: unknown): string {
  if (!Array.isArray(value)) return typeof value === "string" ? value : String(value);
  if (value.length === 3 && typeof value[0] === "string" && typeof value[1] === "string" && Array.isArray(value[2])) {
    const operators: Record<string, string> = { is: "=", is_not: "≠", contains: "contains", does_not_contain: "does not contain" };
    return `${value[1]} ${operators[value[0]] ?? value[0]} ${value[2].map(scopeValue).join(", ")}`;
  }
  return value.map(scopeValue).join("; ");
}
function contextSection(data: ReportData, t: Copy) {
  const context = { filters: data.filters, goal: data.goals };
  const rows = Object.entries(context).filter(([, value]) => value?.length);
  if (!rows.length) return "";
  return `${separator}<div style="${text(14, ink, 600)}padding-bottom:8px;">${escapeHtml(t.context)}</div>${rows.map(([key, value]) => `<div style="${text(12, muted)}padding-bottom:4px;overflow-wrap:anywhere;">${escapeHtml(t[key as keyof Copy] ?? key)}: ${escapeHtml(scopeValue(value))}</div>`).join("")}`;
}
function seoSection(sites: SiteReport[], t: Copy) {
  return sites.filter(site => site.seo).map(site => {
    const seo = site.seo!;
    return `${separator}<div style="${text(14, ink, 600)}padding-bottom:6px;">Search Console${sites.length > 1 ? ` · ${escapeHtml(site.domain)}` : ""}</div><div style="${text(12, muted)}padding-bottom:12px;">${escapeHtml(seo.date)} · ${escapeHtml(seo.timezone)}</div>${table(`<tr><td style="${text(13)}">${escapeHtml(t.clicks)} <b>${escapeHtml(formatValue("clicks", seo.data.summary.clicks, t))}</b></td><td style="${text(13)}">${escapeHtml(t.impressions)} <b>${escapeHtml(formatValue("impressions", seo.data.summary.impressions, t))}</b></td></tr>`)}`;
  }).join("");
}
export function safeLink(url: string) {
  try { const parsed = new URL(url); return ["http:", "https:"].includes(parsed.protocol) ? escapeHtml(parsed.href) : ""; } catch { return ""; }
}
export function renderNotificationEmail(message: NotificationMessage) {
  const data = (message.data ?? {}) as ReportData, language = data.language === "zh" ? "zh" : "en", t = copy[language];
  const plain = [message.title, message.text, message.reportUrl].join("\n\n");
  const linkLabel = data.sites && data.sites.length > 1 ? t.settings : t.dashboard;
  const href = safeLink(message.reportUrl), link = href ? `<a href="${href}" style="${text(14, action, 600)}text-decoration:none;">${escapeHtml(linkLabel)} ↗</a>` : "";
  const attachments: NotificationEmailAttachment[] = [];
  if (!data.sites?.length || (data.kind !== "daily" && data.kind !== "weekly")) {
    return { subject: message.title.slice(0, 200), text: plain, html: shell(`<div style="${text(20, ink, 600)}padding-bottom:12px;">${escapeHtml(message.title)}</div><div style="${text(14, muted)}white-space:pre-wrap;">${escapeHtml(message.text)}</div><div style="padding-top:22px;">${link}</div>`, t, language), attachments };
  }
  const kind = data.kind, period = kind === "weekly" ? t.weekly : t.daily, compare = kind === "weekly" ? t.previousWeek : t.previousDay;
  const template = data.template === "trend" || data.template === "sites" ? data.template : "overview";
  const canonical = ["visitors", "pageviews", "visits", "views_per_visit", "visit_duration", "bounce_rate"];
  const metrics = [...new Set(data.metrics ?? canonical.filter(metric => data.sites!.some(site => Object.hasOwn(site.values, metric))))];
  const first = data.sites[0]!, heading = template === "sites" || data.sites.length > 1 ? message.title : first.domain;
  const body = template === "sites" ? sitesSection(data.sites, metrics, t, compare, kind, language, attachments) : data.sites.map((site, i) => `${i ? separator : ""}${data.sites!.length > 1 ? siteHeading(site, kind, language) : ""}${siteSection(site, template, metrics, t, compare, kind, attachments)}`).join("");
  attachments.push({ filename: "evumi.png", content: notificationEmailLogo, contentType: "image/png", contentId: "evumi-brand" });
  const html = shell(`${table(`<tr><td style="${text(14, ink, 600)}"><img src="cid:evumi-brand" width="24" height="24" alt="" style="vertical-align:middle;border:0;margin-right:8px;">Evumi <span style="${text(12, muted)}">Analytics</span></td></tr>`)}
${table(`<tr><td class="stack" valign="baseline" style="${text(28, ink, 600)}letter-spacing:-0.7px;padding:22px 0 8px;overflow-wrap:anywhere;">${escapeHtml(heading)}</td><td class="stack report-kind" width="42%" align="right" valign="baseline" style="${text(13, muted)}padding:22px 0 8px;">${escapeHtml(period)} / ${escapeHtml(template === "trend" ? t.trendTemplate : template === "sites" ? t.sitesTemplate : t.overview)}</td></tr>`)}
${data.sites.length === 1 && template !== "sites" ? `<div style="${text(13, muted)}padding-bottom:30px;">${escapeHtml(periodLabel(first, kind, language))} · ${escapeHtml(first.timezone)}</div>` : '<div style="height:24px;"></div>'}
${body}${contextSection(data, t)}${seoSection(data.sites, t)}${separator}${link}`, t, language);
  const subject = `${heading} · ${period}${data.sites.length === 1 ? ` · ${periodLabel(first, kind, language)}` : ""}`;
  return { subject: subject.slice(0, 200), text: plain, html, attachments };
}
function shell(content: string, t: Copy, language: "en" | "zh") {
  return `<!doctype html><html lang="${language === "zh" ? "zh-CN" : "en"}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><title>Evumi</title><style>@media screen and (max-width:580px){.email-body{padding:24px 20px!important}.email-outer{padding:12px 8px!important}.stack{display:block!important;width:100%!important;box-sizing:border-box!important;padding-left:0!important;padding-right:0!important}.hero,.site-identity{padding-bottom:24px!important}.ranking-right{padding-top:24px!important}.report-kind{text-align:left!important;padding-top:0!important}.metric-row{display:block!important}.metric-column{display:inline-block!important;width:50%!important;box-sizing:border-box!important;vertical-align:top!important}.metric-column:nth-child(even){padding-right:0!important}}</style></head><body style="margin:0;padding:0;background:${page};">${table(`<tr><td align="center" class="email-outer" style="padding:24px 12px;"><!--[if mso]><table role="presentation" width="760" cellpadding="0" cellspacing="0"><tr><td><![endif]-->${table(`<tr><td class="email-body" style="padding:36px 44px 24px;overflow-wrap:anywhere;word-break:break-word;">${content}</td></tr>`, "max-width:760px;background:#ffffff;border-radius:6px;")}<!--[if mso]></td></tr></table><![endif]-->${table(`<tr><td style="${text(12, muted)}padding:16px 28px;">${escapeHtml(t.footer)}</td></tr>`, "max-width:760px;")}</td></tr>`, `background:${page};`)}</body></html>`;
}
