import { test, expect } from "bun:test";
import { ControlDatabase, consumeEmailQuota, checkEmailQuota } from "@evumi/db";
import type { NotificationEmail, NotificationEmailOutcome } from "@evumi/auth/server";
import { NotificationService, maskEmail } from "./notifications";
import { NotificationEngine } from "./notification-engine";
import { renderNotificationEmail } from "./notification-email";

const key = Buffer.alloc(32, 7).toString("base64");
const labels = Array.from(
  { length: 24 },
  (_, h) => `2026-10-20 ${String(h).padStart(2, "0")}:00:00`,
);
function fixture({ mailConfigured = true } = {}) {
  const db = new ControlDatabase(":memory:");
  db.sqlite
    .query("INSERT INTO user(id,name,email,email_verified,image,created_at,updated_at) VALUES (?,?,?,1,NULL,0,0)")
    .run("owner", "Owner", "owner@test.invalid");
  db.sqlite.query("INSERT INTO instance_admins VALUES (?,?)").run("owner", 1);
  const team = db.createTeam("owner", "Team"),
    site = db.createSite("owner", team.id, "example.test", "UTC");
  const actor = { userId: "owner" };
  const service = new NotificationService(db, () => key, () => mailConfigured);
  const sent: NotificationEmail[] = [];
  let outcome: NotificationEmailOutcome = { status: "accepted", messageId: "re_1" };
  const queries: any[] = [];
  const engine = new NotificationEngine(service, {
    appUrl: "https://evumi.test",
    analytics: async (_path, raw: any) => {
      queries.push(raw.query);
      const dimension = raw.query.dimensions?.[0];
      if (dimension === "time:hour")
        return {
          // Only two non-empty buckets; the rest come from time labels.
          results: [
            { dimensions: [labels[9]], metrics: [30] },
            { dimensions: [labels[14]], metrics: [44] },
          ],
          meta: { time_labels: labels },
          query: raw.query,
        };
      if (dimension === "visit:source")
        return {
          results: [{ dimensions: ["<script>alert(1)</script>"], metrics: [5] }],
          meta: {},
          query: raw.query,
        };
      return {
        results: [
          {
            dimensions: dimension ? ["/"] : [],
            metrics: raw.query.metrics.map((m: string) =>
              m === "bounce_rate" ? 40 : m === "visit_duration" ? 102 : 12,
            ),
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
    transport: async () => {
      throw new Error("email must not use the HTTPS transport");
    },
    email: async (email) => {
      sent.push(email);
      return outcome;
    },
  });
  let n = 0;
  const emailChannel = (email = `team${++n}@example.test`) =>
    service.createChannel(actor, team.id, {
      idempotencyKey: email,
      name: `Email ${n}`,
      provider: "email",
      parameters: { email },
      siteIds: [site.id],
      status: "active",
    });
  const send = async (channelId: string, template = "overview") => {
    const rule = service.saveRule(actor, team.id, {
      idempotencyKey: crypto.randomUUID(),
      name: "每日流量",
      config: {
        kind: "daily",
        template,
        language: "zh",
        siteIds: [site.id],
        channelIds: [channelId],
        timezone: "UTC",
      },
    });
    const preview = await engine.preview(actor, team.id, rule.id);
    const queued = engine.sendPreview(actor, team.id, {
      previewId: preview.id,
      idempotencyKey: crypto.randomUUID(),
    });
    await engine.deliver(queued.deliveryIds[0]!);
    return {
      preview,
      delivery: service.delivery(actor, team.id, queued.deliveryIds[0]!),
    };
  };
  return {
    db,
    team,
    site,
    actor,
    service,
    engine,
    sent,
    queries,
    emailChannel,
    send,
    fail: (next: NotificationEmailOutcome) => {
      outcome = next;
    },
  };
}

test("email channels are sealed, masked and limited per team by the instance setting", () => {
  const f = fixture();
  try {
    const first = f.emailChannel("reports@example.test");
    expect(first.destination).toBe("r***@example.test");
    expect(JSON.stringify(first)).not.toContain("reports@");
    expect(
      JSON.stringify(f.db.sqlite.query("SELECT * FROM notification_credentials").all()),
    ).not.toContain("reports@");
    expect(() =>
      f.service.createChannel(f.actor, f.team.id, {
        idempotencyKey: "bad",
        name: "Bad",
        provider: "email",
        parameters: { email: "not-an-address" },
        siteIds: [f.site.id],
      }),
    ).toThrow("email: invalid value");
    f.emailChannel();
    f.emailChannel();
    expect(() => f.emailChannel()).toThrow("email channel limit");
    // Archived channels free a slot; other providers never count.
    f.service.updateChannel(f.actor, f.team.id, first.id, {
      version: first.version,
      status: "archived",
    });
    f.emailChannel();
    f.db.sqlite.query("UPDATE email_delivery_settings SET team_email_channels=0").run();
    expect(() => f.emailChannel()).toThrow("disabled by the instance administrator");
  } finally {
    f.db.close();
  }
});

test("email channels require the deployment's mail configuration", () => {
  const f = fixture({ mailConfigured: false });
  try {
    expect(() => f.emailChannel()).toThrow("RESEND_API_KEY");
  } finally {
    f.db.close();
  }
});

test("email delivery renders the report, uses the delivery id for idempotency and honours the daily cap", async () => {
  const f = fixture();
  try {
    const channel = f.emailChannel("ops@example.test");
    const { delivery } = await f.send(channel.id);
    expect(delivery.status).toBe("accepted");
    expect(f.sent).toHaveLength(1);
    const mail = f.sent[0]!;
    expect(mail.to).toBe("ops@example.test");
    expect(mail.idempotencyKey).toBe(`evumi-delivery-${delivery.id}`);
    expect(mail.subject).toContain("example.test · 日报");
    expect(mail.html).toContain("独立访客");
    expect(mail.html).toContain("查看统计");
    expect(mail.html).toContain("1m 42s");
    expect(mail.html).not.toContain("<script>");
    expect(mail.text).toContain("<script>");
    expect(mail.attachments?.some(a => a.contentType === "image/png")).toBe(true);
    expect(mail.text).toContain("https://evumi.test/example.test");

    // A provider rate limit retries with the same idempotency key.
    f.fail({ status: "retrying", code: "provider_rate_limited" });
    const retried = await f.send(channel.id);
    expect(retried.delivery.status).toBe("retrying");
    expect(retried.delivery.errorCode).toBe("provider_rate_limited");

    // Two emails used today; a cap of two skips the next one without sending.
    f.fail({ status: "accepted" });
    f.db.sqlite
      .query("UPDATE email_delivery_settings SET team_daily_notification_emails=2")
      .run();
    const before = f.sent.length;
    const capped = await f.send(channel.id);
    expect(capped.delivery.status).toBe("skipped");
    expect(capped.delivery.errorCode).toBe("team_email_daily_limit");
    expect(f.sent).toHaveLength(before);
  } finally {
    f.db.close();
  }
});

test("trend template stores per-bucket visitors and sends an inline line chart", async () => {
  const f = fixture();
  try {
    const channel = f.emailChannel();
    const { preview } = await f.send(channel.id, "trend");
    const trendQuery = f.queries.find((q) => q.dimensions?.[0] === "time:hour");
    expect(trendQuery.include.time_labels).toBe(true);
    const data = preview.message.data as any;
    expect(data.template).toBe("trend");
    expect(data.sites[0].series).toHaveLength(24);
    expect(data.sites[0].series[14]).toEqual({ label: labels[14], visitors: 44 });
    expect(data.sites[0].series[0].visitors).toBe(0);
    const html = f.sent[0]!.html;
    expect(html).toContain("按小时");
    expect(html).toContain("cid:");
    expect(html).toContain("&lt;script&gt;");
    expect(f.sent[0]!.attachments?.some(a => a.content.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])))).toBe(true);
    expect(html).toContain("热门页面");
  } finally {
    f.db.close();
  }
});

test("renderer handles tests, sites and old rules without a template", () => {
  const plain = renderNotificationEmail({
    schemaVersion: 1,
    title: "Evumi test notification",
    text: "No analytics data is included.",
    reportUrl: "https://evumi.test/teams/t/settings/notifications",
    data: { test: true },
    observedAt: 0,
  });
  expect(plain.subject).toBe("Evumi test notification");
  expect(plain.html).toContain("No analytics data is included.");
  const site = (domain: string, visitors: number) => ({
    domain,
    timezone: "UTC",
    start: Date.parse("2026-10-12T00:00:00Z"),
    end: Date.parse("2026-10-19T00:00:00Z"),
    values: { visitors, pageviews: visitors * 2 },
    comparison: {
      metrics: ["visitors", "pageviews"],
      results: [{ deltas: [{ change: -4.2, unit: "percentage" }, null] }],
    },
  });
  const sites = renderNotificationEmail({
    schemaVersion: 1,
    title: "Team weekly",
    text: "",
    reportUrl: "https://evumi.test/teams/t",
    data: { kind: "weekly", template: "sites", sites: [site("a.test", 4186), site("b.test", 892)] },
    observedAt: 0,
  });
  expect(sites.subject).toBe("Team weekly · Weekly report");
  expect(sites.html).toContain("4,186");
  expect(sites.html).toContain("−4.2%");
  expect(sites.html).toContain("cross-site visitors are not combined");
  // Payloads stored before templates existed render as an overview.
  const legacy = renderNotificationEmail({
    schemaVersion: 1,
    title: "Daily",
    text: "",
    reportUrl: "https://evumi.test/a.test",
    data: { sites: [site("a.test", 10)] },
    observedAt: 0,
  });
  expect(legacy.html).toContain("View dashboard");
  expect(maskEmail("x@y.test")).toBe("x***@y.test");
});


test("email activation rechecks lowered limits without counting itself twice", () => {
  const f = fixture();
  try {
    const first = f.emailChannel(), second = f.emailChannel(), third = f.emailChannel();
    const paused = f.service.updateChannel(f.actor, f.team.id, first.id, { version: first.version, status: "paused" });
    f.db.sqlite.query("UPDATE email_delivery_settings SET team_email_channels=2").run();
    expect(() => f.service.updateChannel(f.actor, f.team.id, first.id, { version: paused.version, status: "active" })).toThrow("email channel limit");
    expect(f.service.channel(f.team.id, first.id).status).toBe("paused");
    f.service.updateChannel(f.actor, f.team.id, third.id, { version: third.version, status: "archived" });
    const active = f.service.updateChannel(f.actor, f.team.id, first.id, { version: paused.version, status: "active" });
    expect(active.status).toBe("active");
    f.db.sqlite.query("UPDATE email_delivery_settings SET team_email_channels=0").run();
    expect(() => f.service.updateChannel(f.actor, f.team.id, first.id, { version: active.version, status: "active" })).toThrow("disabled by the instance administrator");
    // Administrative shutoff must still allow pausing and archiving existing channels.
    expect(f.service.updateChannel(f.actor, f.team.id, second.id, { version: second.version, status: "paused" }).status).toBe("paused");
  } finally { f.db.close(); }
});

test("zero channels stops queued reports and channel tests without spending quotas", async () => {
  const f = fixture();
  try {
    const channel = f.emailChannel();
    const queued = f.engine.test(f.actor, f.team.id, { channelId: channel.id, idempotencyKey: "test-before-disable" });
    f.db.sqlite.query("UPDATE email_delivery_settings SET team_email_channels=0").run();
    await f.engine.deliver(queued.deliveryIds[0]!);
    expect(f.service.delivery(f.actor, f.team.id, queued.deliveryIds[0]!)).toMatchObject({ status: "skipped", errorCode: "email_channels_disabled", attempts: 0 });
    expect((await f.send(channel.id)).delivery.errorCode).toBe("email_channels_disabled");
    expect(f.sent).toHaveLength(0);
    expect(f.db.sqlite.query("SELECT * FROM email_daily_usage").all()).toHaveLength(0);
    expect(f.db.sqlite.query("SELECT * FROM notification_rate_usage WHERE bucket LIKE 'email-day:%'").all()).toHaveLength(0);
  } finally { f.db.close(); }
});

test("notification email shares normalized recipient quota with auth mail across channels", async () => {
  const f = fixture();
  try {
    const first = f.emailChannel("Ops@example.test"), second = f.emailChannel("ops@example.test");
    consumeEmailQuota(f.db, " ops@example.test ");
    consumeEmailQuota(f.db, "ops@example.test");
    expect((await f.send(first.id)).delivery.status).toBe("accepted");
    expect(() => checkEmailQuota(f.db, "OPS@example.test")).toThrow("Daily email limit");
    expect((await f.send(second.id)).delivery).toMatchObject({ status: "skipped", errorCode: "recipient_email_daily_limit", attempts: 0 });
    const queued = f.engine.test(f.actor, f.team.id, { channelId: second.id, idempotencyKey: "recipient-capped-test" });
    await f.engine.deliver(queued.deliveryIds[0]!);
    expect(f.service.delivery(f.actor, f.team.id, queued.deliveryIds[0]!).errorCode).toBe("recipient_email_daily_limit");
    expect(f.sent).toHaveLength(1);
    expect(f.db.sqlite.query("SELECT count FROM notification_rate_usage WHERE bucket LIKE 'email-day:%'").get()).toEqual({ count: 1 });
    f.db.sqlite.query("UPDATE email_delivery_settings SET enabled=0").run();
    expect((await f.send(second.id)).delivery.status).toBe("accepted");
    expect(f.sent).toHaveLength(2);
  } finally { f.db.close(); }
});

test("email recipients reject lists and display names that bypass mailbox quotas", () => {
  const f = fixture();
  try {
    for (const recipient of ["a,b@example.test", "a;b@example.test", "<a@example.test>", "a@example.test,b", "a@example.test;other", "a(comment)@example.test"])
      expect(() => f.emailChannel(recipient)).toThrow("email: invalid value");
    expect(f.emailChannel("ops+reports@example.test").provider).toBe("email");
  } finally { f.db.close(); }
});

test("provider retries reserve recipient quota again and stop when it is exhausted", async () => {
  const f = fixture();
  try {
    const channel = f.emailChannel("retry@example.test");
    f.db.sqlite.query("UPDATE email_delivery_settings SET daily_limit=2").run();
    f.fail({ status: "retrying", code: "provider_rate_limited" });
    const { delivery } = await f.send(channel.id);
    const retry = async () => {
      f.db.sqlite.query("UPDATE notification_deliveries SET next_attempt_at=0 WHERE id=?").run(delivery.id);
      await f.engine.deliver(delivery.id);
      return f.service.delivery(f.actor, f.team.id, delivery.id);
    };
    expect((await retry()).attempts).toBe(2);
    expect(await retry()).toMatchObject({ status: "skipped", errorCode: "recipient_email_daily_limit", attempts: 2 });
    expect(f.sent).toHaveLength(2);
    expect(f.sent[0]!.idempotencyKey).toBe(f.sent[1]!.idempotencyKey);
    expect(f.db.sqlite.query("SELECT count FROM notification_rate_usage WHERE bucket LIKE 'email-day:%'").get()).toEqual({ count: 2 });
  } finally { f.db.close(); }
});

test("minute throttling does not spend either daily email quota", async () => {
  const f = fixture();
  try {
    const channel = f.emailChannel("limited@example.test");
    f.db.sqlite.query("INSERT INTO notification_rate_usage VALUES (?,?,30)").run(`team:${f.team.id}`, Math.floor(Date.now() / 60000));
    const { delivery } = await f.send(channel.id);
    expect(delivery).toMatchObject({ status: "retrying", errorCode: "local_rate_limited", attempts: 0 });
    expect(f.sent).toHaveLength(0);
    expect(f.db.sqlite.query("SELECT * FROM email_daily_usage").all()).toHaveLength(0);
    expect(f.db.sqlite.query("SELECT * FROM notification_rate_usage WHERE bucket LIKE 'email-day:%'").all()).toHaveLength(0);
  } finally { f.db.close(); }
});


for (const template of ["overview", "sites"]) {
  test(`${template} reports store their own real visitor trend`, async () => {
    const f = fixture();
    try {
      const channel = f.emailChannel();
      const { preview } = await f.send(channel.id, template);
      const data = preview.message.data as any;
      expect(data.sites[0].series).toHaveLength(24);
      expect(data.sites[0].series[14].visitors).toBe(44);
      expect(data.metrics).toContain("views_per_visit");
      expect(f.queries.filter(q => q.dimensions?.[0] === "time:hour")).toHaveLength(1);
    } finally { f.db.close(); }
  });
}
