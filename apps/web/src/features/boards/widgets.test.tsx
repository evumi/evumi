import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import * as m from "@evumi/i18n/messages";
import type { BoardWidget, Site } from "@evumi/shared";
import { newWidget } from "./layout";
import { createRequestLimiter } from "./request-limit";
import { metricDisplay, metricValue, WidgetContent, widgetTitle, type BoardRuntime } from "./widgets";

const site = { id: "site-1", teamId: "team-1", name: "Shop", domain: "secret-shop.example", timezone: "Europe/Berlin", createdAt: 0 } as Site;
const runtime: BoardRuntime = { selection: { period: "28d" }, now: Date.UTC(2026, 10, 15, 12), limit: createRequestLimiter(4) };
const render = (node: React.ReactNode) => renderToStaticMarkup(<QueryClientProvider client={new QueryClient()}>{node}</QueryClientProvider>);
// Messages render in the test runtime's locale; compare with the same message functions.
const escaped = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#x27;");

test("a note is plain text: markup in it is shown, not interpreted", () => {
  const note = { ...newWidget("note", "n", ""), text: "<img src=x onerror=alert(1)>\n**bold** [link](https://example.test)" } as BoardWidget;
  const html = render(<WidgetContent widget={note} runtime={runtime} enabled />);
  expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
  expect(html).not.toContain("<img");
  expect(html).not.toContain("<a ");
  expect(html).toContain("**bold** [link](https://example.test)");
  expect(html).toContain("whitespace-pre-wrap");
});

test("a widget without a readable site says why and never names the site", () => {
  const widget = newWidget("metric", "a", site.id);
  const removed = render(<WidgetContent widget={widget} unavailable="removed" runtime={runtime} enabled />);
  expect(removed).toContain(escaped(m.board_widget_removed_title()));
  expect(removed).toContain(escaped(m.board_widget_removed_site()));
  const hidden = render(<WidgetContent widget={widget} unavailable="no_access" runtime={runtime} enabled />);
  expect(hidden).toContain(escaped(m.board_widget_no_access_title()));
  expect(hidden).toContain(escaped(m.board_widget_no_access_help()));
  for (const html of [removed, hidden]) {
    expect(html).not.toContain(site.domain);
    expect(html).not.toContain("Shop");
    expect(html).not.toContain(site.id);
  }
  // No state from the server is treated as a removed source, not as an empty report.
  expect(render(<WidgetContent widget={widget} runtime={runtime} enabled />)).toContain(escaped(m.board_widget_removed_title()));
});

test("every kind renders its loading state before data arrives, on and off screen", () => {
  for (const kind of ["metric", "timeseries", "breakdown", "funnel", "retention", "realtime"] as const) {
    const widget = { ...newWidget(kind, kind, site.id), ...(kind === "funnel" ? { funnelId: "f1" } : {}) } as BoardWidget;
    for (const enabled of [true, false]) {
      const html = render(<WidgetContent widget={widget} site={site} runtime={runtime} enabled={enabled} />);
      expect([kind, enabled, html.includes('data-slot="skeleton"')]).toEqual([kind, enabled, true]);
      expect(html).not.toContain(escaped(m.board_widget_removed_title()));
    }
  }
});

test("widgets are titled by what they show unless their author named them", () => {
  expect(widgetTitle(newWidget("metric", "a", "s"))).toBe(m.unique_visitors_716b57());
  expect(widgetTitle({ ...newWidget("timeseries", "a", "s"), metrics: ["visitors", "bounceRate"] } as BoardWidget)).toBe(`${m.unique_visitors_716b57()} · ${m.bounce_rate_2ec91d()}`);
  expect(widgetTitle(newWidget("retention", "a", "s"))).toBe(m.board_kind_retention());
  expect(widgetTitle(newWidget("realtime", "a", "s"))).toBe(m.board_kind_realtime());
  expect(widgetTitle(newWidget("note", "a", ""))).toBe("");
  expect(widgetTitle({ ...newWidget("breakdown", "a", "s"), title: "Top sources" })).toBe("Top sources");
});

test("metric values match the site dashboard's formatting; unknown is never shown as zero", () => {
  const totals = { visitors: 5200, visits: 400, pageviews: 1000, bounceRate: 41.26, visitDuration: 125.4 };
  expect(metricDisplay("visitors", metricValue(totals, "visitors"))).toBe("5.2k");
  expect(metricDisplay("viewsPerVisit", metricValue(totals, "viewsPerVisit"))).toBe("2.50");
  expect(metricDisplay("bounceRate", metricValue(totals, "bounceRate"))).toBe("41.3%");
  expect(metricDisplay("visitDuration", metricValue(totals, "visitDuration"))).toBe("2:05");
  expect(metricDisplay("visitors", 0)).toBe("0");
  expect(metricValue({ ...totals, visits: 0 }, "viewsPerVisit")).toBeNull();
  expect(metricValue({ ...totals, bounceRate: null }, "bounceRate")).toBeNull();
  expect(metricDisplay("bounceRate", null)).toBe("—");
  expect(metricValue(undefined, "visitors")).toBeNull();
});
