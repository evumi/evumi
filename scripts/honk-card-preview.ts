/**
 * Renders what the Honk channel sends, in light and dark Telegram themes, from
 * synthetic snapshots (clearly labelled demo data).
 *
 *   bun scripts/honk-card-preview.ts > docs/design/honk-card-preview.html
 */
import { deflateSync } from "node:zlib";
import type { NotificationMessage } from "@evumi/shared";
import { renderHonkCard } from "../apps/server/src/services/notification-honk";

const hours = [8, 6, 4, 3, 4, 8, 11, 20, 29, 38, 32, 27, 33, 41, 37, 32, 27, 36, 32, 44, 42, 25, 24, 13];
const days = [512, 604, 588, 640, 702, 455, 684];
const day = Date.UTC(2026, 9, 19, 16),
  week = Date.UTC(2026, 9, 13, 16);
const comparison = (deltas: (number | null)[], metrics: string[]) => ({
  metrics,
  results: [{ deltas: deltas.map((change, i) => ({ change, ...(metrics[i] === "bounce_rate" ? { unit: "percentage_points" } : {}) })) }],
});
const metrics = ["visitors", "pageviews", "visits", "views_per_visit", "visit_duration", "bounce_rate"];
const site = (domain: string, scale: number, series: number[], kind: "daily" | "weekly") => ({
  siteId: domain,
  domain,
  timezone: "Asia/Shanghai",
  start: kind === "daily" ? day : week,
  end: (kind === "daily" ? day : week) + (kind === "daily" ? 1 : 7) * 86400000,
  values: {
    visitors: Math.round(684 * scale),
    pageviews: Math.round(1246 * scale),
    visits: Math.round(732 * scale),
    views_per_visit: 1.7,
    visit_duration: 102,
    bounce_rate: 61.8,
  },
  comparison: comparison([12.8, 18.4, 10.7, 6.9, 16.1, -3.2], metrics),
  topSources: { results: [["Google", 312], ["Direct / None", 188], ["github.com", 74], ["news.ycombinator.com", 41], ["Bing", 18]].map(([d, v]) => ({ dimensions: [d], metrics: [v] })) },
  topPages: { results: [["/", 402], ["/docs/getting-started", 133], ["/pricing", 96], ["/blog/privacy-friendly-analytics", 58], ["/changelog", 21]].map(([d, v]) => ({ dimensions: [d], metrics: [v] })) },
  series: series.map((visitors, i) => ({
    label: kind === "daily" ? `2026-10-20 ${String(i).padStart(2, "0")}:00:00` : `2026-10-${String(14 + i).padStart(2, "0")}`,
    visitors: Math.round(visitors * scale),
  })),
});
const message = (title: string, data: Record<string, unknown>, text = "Synthetic preview data"): NotificationMessage => ({
  schemaVersion: 1,
  title,
  text,
  reportUrl: "https://evumi.example/douni.one",
  data,
  observedAt: day,
});
const samples: [string, NotificationMessage][] = [
  ["日报 · 简洁概览", message("douni.one 日报", { kind: "daily", template: "overview", language: "zh", metrics, sites: [site("douni.one", 1, hours, "daily")] })],
  ["Weekly · Trend", message("Weekly trend", { kind: "weekly", template: "trend", language: "en", metrics: metrics.slice(0, 4), sites: [site("douni.one", 6.2, days, "weekly")] })],
  ["日报 · 多站点汇总", message("产品站点日报", { kind: "daily", template: "sites", language: "zh", metrics: ["visitors", "pageviews"], sites: [site("douni.one", 1, hours, "daily"), site("docs.douni.one", 0.42, hours.slice().reverse(), "daily"), site("blog.douni.one", 0.18, hours.map((v, i) => v + (i % 5) * 3), "daily")] })],
  ["阈值告警 · 已触发", message("首页访客骤降", {
    kind: "threshold", language: "zh",
    sites: [{ ...site("douni.one", 1, [], "daily"), values: { visitors: 6 }, comparison: comparison([-78.6], ["visitors"]) }],
    alert: { metric: "visitors", operator: "below", threshold: 10, windowMinutes: 60, recovered: false },
  })],
  ["Change alert · Recovered", message("Recovered: Signup surge", {
    kind: "change", language: "en",
    sites: [{ ...site("douni.one", 1, [], "daily"), values: { events: 182 }, comparison: comparison([24.1], ["events"]) }],
    alert: { metric: "events", operator: "above", threshold: 50, windowMinutes: 30, recovered: true },
  })],
  ["Channel test", message("Evumi test notification", { test: true }, "This is a requested channel test. No analytics data is included.")],
];
const themes = {
  light: { bg: "#ffffff", text: "#000000", hint: "#8e8e93", link: "#007aff", separator: "#e5e5ea", page: "#efeff4" },
  dark: { bg: "#1c1c1e", text: "#ffffff", hint: "#8e8e93", link: "#0a84ff", separator: "#38383a", page: "#000000" },
};
const escape = (v: string) => v.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const columns = samples.map(([name, m]) => {
  const card = renderHonkCard(m);
  const size = card.html ? `${Buffer.byteLength(card.html)} B raw · ${deflateSync(card.html, { level: 9 }).byteLength} B zlib` : "text fallback";
  const phones = (["light", "dark"] as const).map((theme) => {
    const c = themes[theme];
    return `<div class="phone" style="background:${c.page};--tg-theme-bg-color:${c.bg};--tg-theme-text-color:${c.text};--tg-theme-hint-color:${c.hint};--tg-theme-link-color:${c.link};--tg-theme-section-separator-color:${c.separator}">
<div class="banner"><b>${escape(card.title)}</b><span>${escape(card.body)}</span></div>
<div class="bubble">${card.html ?? `<div style="padding:16px;white-space:pre-wrap">${escape(card.body)}</div>`}</div></div>`;
  }).join("");
  return `<section><h2>${escape(name)}</h2><p>${size}</p><div class="pair">${phones}</div></section>`;
}).join("");
console.log(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Honk cards</title>
<style>
body{margin:0;padding:24px 16px;background:#fafafa;color:#18181b;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif}
h1{font-size:20px;margin:0 0 4px}h2{font-size:15px;margin:0}p{margin:4px 0 12px;color:#71717a;font-size:12px}
section{margin:28px 0}.pair{display:flex;flex-wrap:wrap;gap:16px}
.phone{width:358px;max-width:100%;padding:12px;border-radius:24px;box-sizing:border-box}
.banner{display:flex;flex-direction:column;gap:2px;padding:10px 12px;margin-bottom:10px;border-radius:14px;background:var(--tg-theme-bg-color);color:var(--tg-theme-text-color);font-size:13px}
.banner span{color:var(--tg-theme-hint-color)}
.bubble{background:var(--tg-theme-bg-color);border-radius:18px;overflow:hidden}
</style></head><body><h1>Honk 通知卡片</h1><p>由 renderHonkCard 生成的实际发送内容；数据为合成示例。浅色与深色使用 Telegram 主题变量。</p>${columns}</body></html>`);
