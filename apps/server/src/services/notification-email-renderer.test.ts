import { expect, test } from "bun:test";
import type { NotificationMessage } from "@evumi/shared";
import { renderNotificationEmail } from "./notification-email";

// Same shape as NotificationEngine.buildReport's persisted snapshot.
export function rendererFixture(kind = "daily", template = "overview", language = "en"): NotificationMessage {
  return {
    schemaVersion: 1,
    title: "Traffic <review>",
    text: "Filters: source = search; goal = Signup\nSearch Console · 2026-10-19 (America/Los_Angeles)\nClicks: 17; impressions: 280\n<script>unsafe</script>",
    reportUrl: "https://evumi.test/example.test",
    observedAt: Date.UTC(2026, 9, 21),
    data: {
      kind, template, language, metrics: ["pageviews", "bounce_rate", "visit_duration"],
      filters: [["is", "visit:source", ["search<script>"]]], goals: ["Signup"],
      sites: [{
        domain: "example.test", timezone: "America/Los_Angeles",
        start: Date.UTC(2026, 9, 20, 7), end: Date.UTC(2026, 9, 21, 7),
        values: { visitors: 999, pageviews: 123456789, bounce_rate: 42.5, visit_duration: 102 },
        comparison: { metrics: ["visitors", "pageviews", "bounce_rate", "visit_duration"], results: [{ deltas: [
          { change: 10 }, { change: null }, { change: -2.5, unit: "percentage_points" }, { change: 5 },
        ] }] },
        seo: { date: "2026-10-19", timezone: "America/Los_Angeles", data: { summary: { clicks: 17, impressions: 280 } } },
        topSources: { results: [{ dimensions: ["a".repeat(100) + ".test"], metrics: [1200] }] },
        topPages: { results: [{ dimensions: ["/" + "long-page-path".repeat(20)], metrics: [1000] }] },
        series: Array.from({ length: kind === "weekly" ? 7 : 24 }, (_, i) => ({
          label: kind === "weekly" ? `2026-10-${14 + i}` : `2026-10-20 ${String(i).padStart(2, "0")}:00:00`, visitors: i * 3,
        })),
      }],
    },
  };
}

test("alerts with site snapshots keep their title and body without report period labels", () => {
  for (const kind of ["threshold", "anomaly", "spike", "drop"]) {
    const message = rendererFixture(kind);
    const rendered = renderNotificationEmail(message);
    expect(rendered.subject).toBe(message.title);
    expect(rendered.html).not.toContain("Daily report");
    expect(rendered.html).not.toContain("vs previous day");
    expect(rendered.html).toContain("Traffic &lt;review&gt;");
    expect(rendered.html).toContain("Filters: source = search");
    expect(rendered.html).not.toContain("<script>");
    expect(rendered.text).toBe([message.title, message.text, message.reportUrl].join("\n\n"));
  }
});

test("overview and sites show selected metrics without injecting internal visitors", () => {
  for (const template of ["overview", "sites"]) {
    const rendered = renderNotificationEmail(rendererFixture("daily", template));
    expect(rendered.html).toContain("Pageviews");
    expect(rendered.html).toContain("123,456,789");
    expect(rendered.html).toContain("Bounce rate");
    if (template === "overview") expect(rendered.html).toContain("−2.5 pp");
    expect(rendered.html).toContain("1m 42s");
    expect(rendered.html).not.toContain('data-metric="visitors"');
    expect(rendered.html).not.toContain(">999<");
  }
});

test("selected unavailable metrics remain unavailable instead of disappearing", () => {
  const message = rendererFixture();
  (message.data as any).metrics = ["events"];
  const rendered = renderNotificationEmail(message);
  expect(rendered.html).toContain("Events");
  expect(rendered.html).toContain(">—</div>");
  expect(rendered.html).not.toContain("Bounce rate");
});

test("report links describe dashboard and settings destinations in both languages", () => {
  for (const language of ["en", "zh"]) {
    const message = rendererFixture("weekly", "sites", language);
    expect(renderNotificationEmail(message).html).toContain(language === "en" ? "View dashboard" : "查看统计");
    const data = message.data as any;
    data.sites.push({ ...data.sites[0], domain: "second.test" });
    message.reportUrl = "https://evumi.test/teams/team/settings/notifications";
    const rendered = renderNotificationEmail(message);
    expect(rendered.html).toContain(language === "en" ? "Notification settings" : "通知设置");
    expect(rendered.html).not.toContain("View full");
    expect(rendered.html).not.toContain("查看完整");
  }
});

test("each site owns its date and timezone in every multi-site layout", () => {
  for (const template of ["overview", "trend", "sites"]) {
    const message = rendererFixture("daily", template);
    const data = message.data as any;
    data.sites.push({ ...data.sites[0], domain: "tokyo.test", timezone: "Asia/Tokyo", start: Date.UTC(2026, 9, 19, 15), end: Date.UTC(2026, 9, 20, 15) });
    const html = renderNotificationEmail(message).html;
    expect(html).toContain("example.test</div>");
    expect(html).toContain("Oct 20, 2026 · America/Los_Angeles");
    expect(html).toContain("tokyo.test</div>");
    expect(html).toContain("Oct 20, 2026 · Asia/Tokyo");
    expect(renderNotificationEmail(message).subject).not.toContain("Oct 20");
  }
});

test("weekly dates use the exclusive end and local DST boundaries", () => {
  const message = rendererFixture("weekly");
  const site = (message.data as any).sites[0];
  site.timezone = "America/New_York";
  site.start = Date.UTC(2026, 9, 26, 4);
  site.end = Date.UTC(2026, 10, 2, 5);
  expect(renderNotificationEmail(message).html).toContain("Oct 26, 2026 – Nov 1, 2026 · America/New_York");
});

test("HTML renders structured scope and SEO without duplicating the full text report", () => {
  const message = rendererFixture();
  const rendered = renderNotificationEmail(message);
  expect(rendered.html).toContain("Report scope");
  expect(rendered.html).toContain("search&lt;script&gt;");
  expect(rendered.html).toContain("Signup");
  expect(rendered.html).toContain("Search Console");
  expect(rendered.html).toContain("2026-10-19 · America/Los_Angeles");
  expect(rendered.html).toContain("<b>17</b>");
  expect(rendered.html).toContain("<b>280</b>");
  expect(rendered.html).not.toContain("Report details");
  expect(rendered.html).not.toContain("unsafe");
  expect(rendered.html).not.toContain("<script>");
  expect(rendered.text).toBe([message.title, message.text, message.reportUrl].join("\n\n"));
});

test("all six reports use CID PNG lines and preserve template composition", () => {
  for (const kind of ["daily", "weekly"]) for (const template of ["overview", "trend", "sites"]) {
    const rendered = renderNotificationEmail(rendererFixture(kind, template));
    expect(rendered.attachments).toHaveLength(2);
    const attachment = rendered.attachments[0]!;
    expect(attachment.content.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    expect(attachment.contentType).toBe("image/png");
    expect(rendered.html).toContain(`src="cid:${attachment.contentId}"`);
    expect(rendered.html).not.toContain("<svg");
    expect(rendered.html).not.toContain("data:image");
    expect(rendered.html.includes("Top sources")).toBe(template === "trend");
    expect(rendered.html.includes("Top pages")).toBe(template === "trend");
    if (template === "trend") {
      expect(rendered.html.indexOf('data-chart="trend"')).toBeLessThan(rendered.html.indexOf('data-metric="pageviews"'));
      expect(rendered.html.indexOf('data-metric="pageviews"')).toBeLessThan(rendered.html.indexOf("Top sources"));
      expect(rendered.html).toContain("text-overflow:ellipsis;white-space:nowrap");
      expect(rendered.html).toContain('title="' + "a".repeat(100) + '.test"');
    }
  }
});

test("missing chart snapshots stay unavailable and optional sections stay absent", () => {
  const message = rendererFixture();
  const data = message.data as any;
  delete data.sites[0].series;
  delete data.sites[0].seo;
  delete data.filters;
  delete data.goals;
  const rendered = renderNotificationEmail(message);
  expect(rendered.attachments.map(a => a.contentId)).toEqual(["evumi-brand"]);
  expect(rendered.html).toContain("Trend unavailable");
  expect(rendered.html).not.toContain("Search Console");
  expect(rendered.html).not.toContain("Report scope");
});

test("report links reject active schemes while retaining the original plain snapshot", () => {
  const message = rendererFixture();
  message.reportUrl = "javascript:alert(1)";
  const rendered = renderNotificationEmail(message);
  expect(rendered.html).not.toContain("javascript:");
  expect(rendered.text).toContain(message.reportUrl);
});
