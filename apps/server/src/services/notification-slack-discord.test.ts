import { test, expect } from "bun:test";
import { Elysia } from "elysia";
import { ControlDatabase } from "@evumi/db";
import { notificationSlackDiscordMigration } from "../../../../packages/db/src/notifications";
import {
  defaultPreferences,
  validNotificationRule,
  validProviderParameters,
  type NotificationMessage,
} from "@evumi/shared";
import { NotificationService } from "./notifications";
import {
  NotificationEngine,
  monthlyComparisonWindow,
  nextScheduleOccurrence,
  scheduleWindow,
} from "./notification-engine";
import {
  DISCORD_COLOR_ALERT_AMBER,
  DISCORD_COLOR_ALERT_RED,
  DISCORD_COLOR_RECOVERED,
  DISCORD_COLOR_REPORT,
  createNotificationTransport,
  renderDiscordPayload,
  renderSlackPayload,
  sendNotification,
} from "./notification-providers";
import { renderNotificationEmail } from "./notification-email";
import { assetsModule, parseCustomScriptPath } from "../module/assets";
import { ingestModule, parseCustomEventPath } from "../module/ingest";

const key = Buffer.alloc(32, 9).toString("base64");
const metrics = ["visitors", "pageviews", "visits", "bounce_rate", "visit_duration"];

const sampleSite = (domain = "acme.test", page = "/pricing") => ({
  siteId: domain,
  domain,
  timezone: "UTC",
  start: Date.UTC(2026, 1, 1),
  end: Date.UTC(2026, 2, 1),
  values: {
    visitors: 1420,
    pageviews: 3810,
    visits: 1680,
    bounce_rate: 48.2,
    visit_duration: 135,
  },
  comparison: {
    metrics,
    results: [
      {
        deltas: [
          { change: 14.5, unit: "percent" },
          { change: 22.1, unit: "percent" },
          { change: 11.0, unit: "percent" },
          { change: -2.3, unit: "percentage_points" },
          { change: 8.4, unit: "percent" },
        ],
      },
    ],
  },
  topSources: {
    results: [
      { dimensions: ["Google"], metrics: [720] },
      { dimensions: ["GitHub"], metrics: [215] },
    ],
  },
  topPages: {
    results: [
      { dimensions: [page], metrics: [610] },
      { dimensions: ["/"], metrics: [520] },
    ],
  },
});

const sampleMessage = (
  data: Record<string, unknown>,
  title = "Monthly digest",
): NotificationMessage => ({
  schemaVersion: 1,
  title,
  text: "acme.test\nVisitors: 1420 (+14.5%)",
  reportUrl: "https://evumi.test/acme.test",
  data,
  observedAt: Date.UTC(2026, 2, 1, 9, 0, 0),
});

test("Slack Block Kit payload formats monthly reports, escapes mrkdwn, and handles plain-text ok receipts", async () => {
  const msg = sampleMessage({
    kind: "monthly",
    language: "en",
    metrics,
    sites: [sampleSite("acme.test", "/docs/<script>&<!channel>")],
  });
  const payload = renderSlackPayload(msg);
  expect(payload.blocks[0]).toEqual({
    type: "header",
    text: { type: "plain_text", text: "acme.test · Monthly report", emoji: true },
  });
  const serialized = JSON.stringify(payload);
  expect(serialized).toContain("vs previous month");
  expect(serialized).toContain("1,420 (+14.5%)");
  expect(serialized).toContain("Google");
  expect(serialized).toContain("Top sources");
  expect(serialized).toContain("Top pages");
  // Prevent Slack mention/link injection from untrusted page paths.
  expect(serialized).not.toContain("<!channel>");
  expect(serialized).toContain("&lt;!channel&gt;");

  const slackUrl = "https://hooks.slack.com/services/T01234567/B01234567/abcDEF1234567890";
  const sent: { url: string; body: any }[] = [];
  const outcome = await sendNotification(
    "slack",
    { url: slackUrl },
    msg,
    "del-slack-1",
    async (url, body) => {
      sent.push({ url, body: JSON.parse(body) });
      // Real Slack incoming webhooks reply HTTP 200 with plain text "ok".
      return { status: 200, body: "ok" };
    },
    1000,
  );
  expect(outcome).toEqual({
    status: "accepted",
    receipt: { provider: "slack", acceptedAt: 1000 },
  });
  expect(sent[0]!.url).toBe(slackUrl);
  expect(sent[0]!.body.blocks.length).toBeGreaterThan(2);

  // Alert badges render triggered & recovered cleanly.
  const triggered = renderSlackPayload(
    sampleMessage(
      {
        kind: "threshold",
        language: "en",
        sites: [sampleSite()],
        alert: { metric: "visitors", operator: "below", threshold: 50, windowMinutes: 60, recovered: false },
      },
      "Traffic drop",
    ),
  );
  expect(JSON.stringify(triggered)).toContain("Triggered");
  const recovered = renderSlackPayload(
    sampleMessage(
      {
        kind: "threshold",
        language: "en",
        sites: [sampleSite()],
        alert: { metric: "visitors", operator: "below", threshold: 50, windowMinutes: 60, recovered: true },
      },
      "Recovered: Traffic drop",
    ),
  );
  expect(JSON.stringify(recovered)).toContain("Recovered");

  // Business error and rate limit handling.
  expect(
    await sendNotification("slack", { url: slackUrl }, msg, "d", async () => ({
      status: 200,
      body: "invalid_payload",
    })),
  ).toEqual({ status: "failed", code: "provider_business_error" });
  expect(
    await sendNotification("slack", { url: slackUrl }, msg, "d", async () => ({
      status: 429,
      body: "rate_limited",
      retryAfter: "15",
    })),
  ).toEqual({ status: "retrying", code: "provider_rate_limited", retryAfterMs: 15000 });
});

test("Discord Embed payload color-codes reports, alerts, and recovery and accepts HTTP 204 / JSON retry_after", async () => {
  const reportMsg = sampleMessage({
    kind: "monthly",
    language: "en",
    metrics,
    sites: [sampleSite()],
  });
  const reportPayload = renderDiscordPayload(reportMsg);
  expect(reportPayload.embeds).toHaveLength(1);
  expect(reportPayload.embeds[0]!.color).toBe(DISCORD_COLOR_REPORT);
  expect(reportPayload.embeds[0]!.title).toBe("acme.test · Monthly report");
  expect(reportPayload.embeds[0]!.description).toContain("vs previous month");
  expect(reportPayload.embeds[0]!.fields!.some((f) => f.name === "Unique visitors" && f.value.includes("1,420"))).toBe(true);
  expect(reportPayload.embeds[0]!.fields!.some((f) => f.name === "Top sources" && f.value.includes("Google"))).toBe(true);

  const thresholdAlert = renderDiscordPayload(
    sampleMessage(
      {
        kind: "threshold",
        language: "en",
        sites: [sampleSite()],
        alert: { metric: "visitors", operator: "below", threshold: 50, windowMinutes: 60, recovered: false },
      },
      "Traffic drop",
    ),
  );
  expect(thresholdAlert.embeds[0]!.color).toBe(DISCORD_COLOR_ALERT_RED);

  const changeAlert = renderDiscordPayload(
    sampleMessage(
      {
        kind: "change",
        language: "en",
        sites: [sampleSite()],
        alert: { metric: "visitors", operator: "below", threshold: -40, windowMinutes: 60, recovered: false, values: { "acme.test": -62.5 } },
      },
      "Sudden dip",
    ),
  );
  expect(changeAlert.embeds[0]!.color).toBe(DISCORD_COLOR_ALERT_AMBER);
  expect(changeAlert.embeds[0]!.fields![0]!.value).toContain("−62.5%");

  const recoveredAlert = renderDiscordPayload(
    sampleMessage(
      {
        kind: "threshold",
        language: "en",
        sites: [sampleSite()],
        alert: { metric: "visitors", operator: "below", threshold: 50, windowMinutes: 60, recovered: true },
      },
      "Recovered: Traffic drop",
    ),
  );
  expect(recoveredAlert.embeds[0]!.color).toBe(DISCORD_COLOR_RECOVERED);

  const discordUrl = "https://discord.com/api/webhooks/123456789012345678/SecretWebhookToken_abc-123";
  expect(
    await sendNotification("discord", { url: discordUrl }, reportMsg, "d1", async () => ({
      status: 204,
      body: "",
    }), 2000),
  ).toEqual({
    status: "accepted",
    receipt: { provider: "discord", acceptedAt: 2000 },
  });

  expect(
    await sendNotification("discord", { url: discordUrl }, reportMsg, "d2", async () => ({
      status: 200,
      body: JSON.stringify({ id: "987654321098765432" }),
    }), 3000),
  ).toEqual({
    status: "accepted",
    receipt: { provider: "discord", acceptedAt: 3000, messageId: "987654321098765432" },
  });

  expect(
    await sendNotification("discord", { url: discordUrl }, reportMsg, "d3", async () => ({
      status: 429,
      body: JSON.stringify({ retry_after: 4.5 }),
    })),
  ).toEqual({ status: "retrying", code: "provider_rate_limited", retryAfterMs: 4500 });
});

test("Slack and Discord webhook URLs are strictly validated and guarded by the SSRF-safe pinned transport", async () => {
  for (const badSlack of [
    "http://hooks.slack.com/services/T1/B1/tok",
    "https://evil.test/services/T1/B1/tok",
    "https://hooks.slack.com/services/T1/B1/tok?x=1",
    "https://hooks.slack.com/other/T1/B1/tok",
  ]) {
    expect(() => validProviderParameters("slack", { url: badSlack })).toThrow();
  }
  for (const badDiscord of [
    "http://discord.com/api/webhooks/123/tok",
    "https://evil.test/api/webhooks/123/tok",
    "https://discord.com/api/webhooks/notdigits/tok",
    "https://discord.com/api/webhooks/123/tok?wait=true",
  ]) {
    expect(() => validProviderParameters("discord", { url: badDiscord })).toThrow();
  }

  // Pinned transport blocks DNS resolving to loopback/private networks for Slack & Discord.
  const privateTransport = createNotificationTransport({
    resolve: async () => [{ address: "127.0.0.1", family: 4 }],
  });
  const msg = sampleMessage({ test: true }, "Test");
  expect(
    await sendNotification(
      "slack",
      { url: "https://hooks.slack.com/services/T1/B1/secret123" },
      msg,
      "ssrf-slack",
      privateTransport,
    ),
  ).toEqual({ status: "failed", code: "destination_blocked" });
  expect(
    await sendNotification(
      "discord",
      { url: "https://discord.com/api/webhooks/123456789/secret123" },
      msg,
      "ssrf-discord",
      privateTransport,
    ),
  ).toEqual({ status: "failed", code: "destination_blocked" });
});

test("monthly schedule window, comparison range, and next-run handle leap years, year boundaries, and DST", () => {
  const rule = (overrides: Record<string, unknown> = {}) =>
    validNotificationRule({
      kind: "monthly",
      siteIds: ["s1"],
      channelIds: ["c1"],
      timezone: "UTC",
      hour: 9,
      minute: 0,
      dayOfMonth: 1,
      ...overrides,
    });

  // Validation enforces dayOfMonth 1..28 and defaults to 1.
  expect(rule().dayOfMonth).toBe(1);
  expect(() => rule({ dayOfMonth: 0 })).toThrow();
  expect(() => rule({ dayOfMonth: 29 })).toThrow();

  // Leap year Feb 2024 (29 days) vs Jan 2024 (31 days).
  const mar2024 = Date.parse("2024-03-01T09:00:00Z");
  const feb2024Win = scheduleWindow(rule(), "UTC", mar2024);
  expect(new Date(feb2024Win.start).toISOString()).toBe("2024-02-01T00:00:00.000Z");
  expect(new Date(feb2024Win.end).toISOString()).toBe("2024-03-01T00:00:00.000Z");
  expect((feb2024Win.end - feb2024Win.start) / 86400000).toBe(29);
  const jan2024Cmp = monthlyComparisonWindow("UTC", mar2024);
  expect(new Date(jan2024Cmp.start).toISOString()).toBe("2024-01-01T00:00:00.000Z");
  expect(new Date(jan2024Cmp.end).toISOString()).toBe("2024-02-01T00:00:00.000Z");
  expect((jan2024Cmp.end - jan2024Cmp.start) / 86400000).toBe(31);

  // Non-leap year Feb 2026 (28 days) and year rollover Jan 2026 -> Dec 2025 vs Nov 2025.
  const jan2026 = Date.parse("2026-01-05T09:00:00Z");
  const dec2025Win = scheduleWindow(rule({ dayOfMonth: 5 }), "UTC", jan2026);
  expect(new Date(dec2025Win.start).toISOString()).toBe("2025-12-01T00:00:00.000Z");
  expect(new Date(dec2025Win.end).toISOString()).toBe("2026-01-01T00:00:00.000Z");
  const nov2025Cmp = monthlyComparisonWindow("UTC", jan2026);
  expect(new Date(nov2025Cmp.start).toISOString()).toBe("2025-11-01T00:00:00.000Z");
  expect(new Date(nov2025Cmp.end).toISOString()).toBe("2025-12-01T00:00:00.000Z");

  // DST-aware calendar month window in America/New_York (March 2026 has 743 hours due to spring-forward).
  const aprNy = Date.parse("2026-04-01T13:00:00Z");
  const marNyWin = scheduleWindow(rule({ timezone: "America/New_York" }), "America/New_York", aprNy);
  expect(new Date(marNyWin.start).toISOString()).toBe("2026-03-01T05:00:00.000Z");
  expect(new Date(marNyWin.end).toISOString()).toBe("2026-04-01T04:00:00.000Z");
  expect((marNyWin.end - marNyWin.start) / 3600000).toBe(743);

  // Next occurrence across year boundary, leap year, DST spring-forward gap and fall-back fold.
  expect(
    new Date(
      nextScheduleOccurrence(rule({ dayOfMonth: 15 }), Date.parse("2026-12-15T09:00:00Z")),
    ).toISOString(),
  ).toBe("2027-01-15T09:00:00.000Z");
  expect(
    new Date(
      nextScheduleOccurrence(rule({ dayOfMonth: 1 }), Date.parse("2028-02-29T00:00:00Z")),
    ).toISOString(),
  ).toBe("2028-03-01T09:00:00.000Z");
  // Spring-forward gap on 2026-03-08 02:30 in America/New_York moves forward to 03:00 EDT (07:00Z).
  expect(
    new Date(
      nextScheduleOccurrence(
        rule({ timezone: "America/New_York", dayOfMonth: 8, hour: 2, minute: 30 }),
        Date.parse("2026-03-08T00:00:00Z"),
      ),
    ).toISOString(),
  ).toBe("2026-03-08T07:00:00.000Z");
  // Fall-back fold on 2026-11-01 01:30 in America/New_York fires once at first occurrence (05:30Z), then moves to Dec 1 (06:30Z).
  const foldRule = rule({ timezone: "America/New_York", dayOfMonth: 1, hour: 1, minute: 30 });
  expect(
    new Date(nextScheduleOccurrence(foldRule, Date.parse("2026-11-01T00:00:00Z"))).toISOString(),
  ).toBe("2026-11-01T05:30:00.000Z");
  expect(
    new Date(nextScheduleOccurrence(foldRule, Date.parse("2026-11-01T05:30:00Z"))).toISOString(),
  ).toBe("2026-12-01T06:30:00.000Z");

  // Cross-timezone monthly rule: schedule in Asia/Tokyo (UTC+9) firing 2026-03-01 09:00+09:00
  // (2026-03-01T00:00:00Z, still Feb 28 in America/Los_Angeles) targets Feb 2026 in site timezone!
  const tokyoRule = rule({ timezone: "Asia/Tokyo", dayOfMonth: 1, hour: 9, minute: 0 });
  const marTokyo = Date.parse("2026-03-01T00:00:00Z");
  const laFebWin = scheduleWindow(tokyoRule, "America/Los_Angeles", marTokyo);
  expect(new Date(laFebWin.start).toISOString()).toBe("2026-02-01T08:00:00.000Z");
  expect(new Date(laFebWin.end).toISOString()).toBe("2026-03-01T08:00:00.000Z");
  const laJanCmp = monthlyComparisonWindow("America/Los_Angeles", marTokyo, tokyoRule.timezone);
  expect(new Date(laJanCmp.start).toISOString()).toBe("2026-01-01T08:00:00.000Z");
  expect(new Date(laJanCmp.end).toISOString()).toBe("2026-02-01T08:00:00.000Z");

  // 23:xx DST spring-forward gap (America/Scoresbysund skips 23:00-23:59 on 2026-03-28 directly to
  // 2026-03-29T00:00-01:00 == 2026-03-29T01:00:00Z): advances to end of gap instead of skipping month!
  const lateGapRule = rule({
    timezone: "America/Scoresbysund",
    dayOfMonth: 28,
    hour: 23,
    minute: 30,
  });
  expect(
    new Date(
      nextScheduleOccurrence(lateGapRule, Date.parse("2026-03-28T12:00:00Z")),
    ).toISOString(),
  ).toBe("2026-03-29T01:00:00.000Z");
});

test("Discord ranking labels escape markdown and revenue metric objects format cleanly without [object Object]", async () => {
  const mdMsg = sampleMessage({
    kind: "monthly",
    language: "en",
    metrics: ["visitors", "total_revenue"],
    sites: [
      {
        ...sampleSite("acme.test", "/[evil](https://phish.test)*_~`<>\\"),
        values: {
          visitors: 1420,
          total_revenue: { value: 1234.5, currency: "USD" },
        },
        comparison: {
          metrics: ["visitors", "total_revenue"],
          results: [{ deltas: [{ change: 10, unit: "percent" }, { change: 25, unit: "percent" }] }],
        },
      },
    ],
  });
  const discord = renderDiscordPayload(mdMsg);
  const pagesField = discord.embeds[0]!.fields!.find((f) => f.name === "Top pages")!;
  expect(pagesField.value).not.toContain("[evil](https://phish.test)");
  expect(pagesField.value).toContain("\\[evil\\]\\(https://phish.test\\)\\*\\_\\~\\`\\<\\>\\\\");
  const revField = discord.embeds[0]!.fields!.find((f) => f.name === "Total revenue")!;
  expect(revField.value).toContain("$1,234.50");
  expect(revField.value).not.toContain("[object Object]");

  const email = renderNotificationEmail({
    ...mdMsg,
    data: { ...(mdMsg.data as Record<string, unknown>), kind: "daily" },
  });
  expect(email.html).toContain("$1,234.50");
  expect(email.html).not.toContain("[object Object]");

  // NotificationEngine.buildReport plain-text formatting for revenue metric objects
  const db = new ControlDatabase(":memory:");
  try {
    db.sqlite
      .query("INSERT INTO user(id,name,email,email_verified,image,created_at,updated_at) VALUES (?,?,?,1,NULL,0,0)")
      .run("owner", "Owner", "owner@test.invalid");
    const team = db.createTeam("owner", "Team");
    const site = db.createSite("owner", team.id, "shop.test", "UTC");
    const actor = { userId: "owner" };
    const service = new NotificationService(db, () => key);
    const ch = service.createChannel(actor, team.id, {
      idempotencyKey: "rev-ch",
      name: "Hook",
      provider: "slack",
      parameters: { url: "https://hooks.slack.com/services/T1/B2/secretTok123" },
      siteIds: [site.id],
      status: "active",
    });
    const r = service.saveRule(actor, team.id, {
      idempotencyKey: "rev-rule",
      name: "Revenue digest",
      config: {
        kind: "daily",
        timezone: "UTC",
        metrics: ["visitors", "total_revenue"],
        siteIds: [site.id],
        channelIds: [ch.id],
      },
    });
    const engine = new NotificationEngine(service, {
      appUrl: "https://evumi.test",
      analytics: async (_path, raw: any) => ({
        results: [
          {
            dimensions: raw.query.dimensions?.length ? ["Google"] : [],
            metrics: raw.query.metrics.map((m: string) =>
              m === "total_revenue" ? { value: 250.75, currency: "USD" } : 50,
            ),
          },
        ],
        meta: { total_rows: 1 },
        query: raw.query,
      }),
      queue: { teamStatus: async () => ({ legacy: { pending: 0 }, partitions: [] }) } as any,
      google: {} as any,
    });
    const built = await engine.buildReport(actor, r, Date.parse("2026-03-02T09:00:00Z"));
    expect(built.message.text).toContain("$250.75");
    expect(built.message.text).not.toContain("[object Object]");
  } finally {
    db.close();
  }
});

test("NotificationEngine builds and delivers monthly digests end-to-end to Slack and Discord channels", async () => {
  const db = new ControlDatabase(":memory:");
  notificationSlackDiscordMigration(db.sqlite);
  try {
    db.sqlite
      .query("INSERT INTO user(id,name,email,email_verified,image,created_at,updated_at) VALUES (?,?,?,1,NULL,0,0)")
      .run("owner", "Owner", "owner@test.invalid");
    const team = db.createTeam("owner", "Team");
    const site = db.createSite("owner", team.id, "acme.test", "UTC");
    const actor = { userId: "owner" };
    const service = new NotificationService(db, () => key);

    const slackChannel = service.createChannel(actor, team.id, {
      idempotencyKey: "slack-1",
      name: "Ops Slack",
      provider: "slack",
      parameters: { url: "https://hooks.slack.com/services/T111/B222/secretSlackToken" },
      siteIds: [site.id],
      status: "active",
    });
    const discordChannel = service.createChannel(actor, team.id, {
      idempotencyKey: "discord-1",
      name: "Ops Discord",
      provider: "discord",
      parameters: { url: "https://discord.com/api/webhooks/111222333/secretDiscordToken" },
      siteIds: [site.id],
      status: "active",
    });
    expect(JSON.stringify(slackChannel)).not.toContain("secretSlackToken");
    expect(JSON.stringify(discordChannel)).not.toContain("secretDiscordToken");

    const now = Date.parse("2026-03-01T09:00:00Z");
    const seenRanges: unknown[] = [];
    const posted: { url: string; body: any }[] = [];
    const engine = new NotificationEngine(service, {
      appUrl: "https://evumi.test",
      now: () => now,
      analytics: async (_path, raw: any) => {
        seenRanges.push({ range: raw.query.date_range, dim: raw.query.dimensions?.[0] ?? null });
        const dim = raw.query.dimensions?.[0];
        if (dim === "time:day") {
          return {
            results: [{ dimensions: ["2026-02-01"], metrics: [40] }],
            meta: { time_labels: ["2026-02-01", "2026-02-28"] },
            query: raw.query,
          };
        }
        return {
          results: [
            {
              dimensions: dim ? [dim === "visit:source" ? "Google" : "/pricing"] : [],
              metrics: raw.query.metrics.map(() => 100),
            },
          ],
          meta: { total_rows: 1 },
          query: raw.query,
        };
      },
      queue: {
        teamStatus: async () => ({ legacy: { pending: 0 }, partitions: [] }),
      } as any,
      google: {} as any,
      transport: async (url, body) => {
        posted.push({ url, body: JSON.parse(body) });
        return url.includes("slack")
          ? { status: 200, body: "ok" }
          : { status: 204, body: "" };
      },
    });

    const monthlyRule = service.saveRule(actor, team.id, {
      idempotencyKey: "monthly-rule",
      name: "Monthly Executive Summary",
      status: "active",
      config: {
        kind: "monthly",
        dayOfMonth: 1,
        hour: 9,
        minute: 0,
        timezone: "UTC",
        siteIds: [site.id],
        channelIds: [slackChannel.id, discordChannel.id],
      },
    });
    const preview = await engine.preview(actor, team.id, monthlyRule.id);
    expect(new Date(preview.nextRunAt).toISOString()).toBe("2026-04-01T09:00:00.000Z");
    // Verify current range is Feb 2026 and comparison range is Jan 2026 (full calendar months!).
    expect(seenRanges[0]).toEqual({
      range: ["2026-02-01T00:00:00.000Z", "2026-02-28T23:59:59.999Z"],
      dim: null,
    });
    expect(seenRanges[1]).toEqual({
      range: ["2026-01-01T00:00:00.000Z", "2026-01-31T23:59:59.999Z"],
      dim: null,
    });

    const sent = engine.sendPreview(actor, team.id, {
      previewId: preview.id,
      idempotencyKey: "send-monthly-1",
    });
    for (const deliveryId of sent.deliveryIds) {
      await engine.deliver(deliveryId);
      expect(service.delivery(actor, team.id, deliveryId).status).toBe("accepted");
    }
    expect(posted).toHaveLength(2);
    expect(posted.some((p) => p.url.includes("hooks.slack.com") && Array.isArray(p.body.blocks))).toBe(true);
    expect(posted.some((p) => p.url.includes("discord.com") && p.body.embeds?.[0]?.color === DISCORD_COLOR_REPORT)).toBe(true);
  } finally {
    db.close();
  }
});

test("CUSTOM_SCRIPT_PATH and CUSTOM_EVENT_PATH validate reserved paths and serve alias routes cleanly", async () => {
  expect(parseCustomScriptPath(undefined)).toBeNull();
  expect(parseCustomScriptPath("/s")).toBe("/s");
  expect(parseCustomScriptPath("/_stats/js/")).toBe("/_stats/js");
  for (const bad of ["s", "/", "/api", "/api/js", "/health", "/health/live", "/sdk", "/a/../b", "/a//b", "/a?x=1"]) {
    expect(() => parseCustomScriptPath(bad)).toThrow();
  }

  expect(parseCustomEventPath(undefined)).toBeNull();
  expect(parseCustomEventPath("/e")).toBe("/e");
  expect(parseCustomEventPath("/_collect/")).toBe("/_collect");
  for (const bad of ["e", "/", "/api", "/api/event", "/health", "/health/ready", "/js", "/sdk", "/a/../b"]) {
    expect(() => parseCustomEventPath(bad)).toThrow();
  }

  // Verify assetsModule mounts /s/:name alongside /js/:name.
  const assets = assetsModule({ customScriptPath: "/s" });
  expect((await assets.handle(new Request("http://localhost/s/missing.js"))).status).toBe(404);
  expect((await assets.handle(new Request("http://localhost/js/LICENSE"))).status).toBe(200);
  const customLicense = await assets.handle(new Request("http://localhost/s/LICENSE"));
  expect(customLicense.status).toBe(200);
  expect(customLicense.headers.get("content-type")).toBe("text/plain");

  // Verify ingestModule accepts POST and OPTIONS at /e in addition to /api/event even when nested under /api.
  const enqueued: unknown[] = [];
  const ingest = ingestModule(
    {
      config: { authSecret: "x".repeat(32) } as any,
      source: {
        resolveDomain: (d) => (d === "acme.test" ? { id: "s1", teamId: "t1", domain: "acme.test" } : null),
        preferences: () => defaultPreferences(),
        salts: () => ["salt-today", "salt-yesterday"],
        nextSequence: () => "1",
      },
      queue: { enqueue: async (items: unknown[]) => { enqueued.push(...items); } },
      bots: { enqueue: async () => {} } as any,
      getPeer: () => "203.0.113.10",
      classifier: { classify: async () => ({ bot: false }) } as any,
    },
    { customEventPath: "/e" },
  );
  const app = new Elysia({ name: "test-root", aot: false }).use(
    new Elysia({ name: "test-api", prefix: "/api", aot: false }).use(ingest),
  );
  const optRes = await app.handle(new Request("http://localhost/e", { method: "OPTIONS" }));
  expect(optRes.status).toBe(204);
  expect(optRes.headers.get("access-control-allow-origin")).toBe("*");

  const body = JSON.stringify({ n: "pageview", u: "https://acme.test/", d: "acme.test" });
  const customPost = await app.handle(
    new Request("http://localhost/e", {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": "Mozilla/5.0" },
      body,
    }),
  );
  expect(customPost.status).toBe(202);
  const defaultPost = await app.handle(
    new Request("http://localhost/api/event", {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": "Mozilla/5.0" },
      body,
    }),
  );
  expect(defaultPost.status).toBe(202);
  expect(enqueued).toHaveLength(2);
});
