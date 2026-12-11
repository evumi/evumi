import { expect, test } from "bun:test";
import { ControlDatabase } from "@evumi/db";
import { validNotificationRule } from "@evumi/shared";
import { NotificationService } from "./notifications";
import { NotificationEngine } from "./notification-engine";
import { anomalySentence } from "./notification-anomaly";
import { renderHonkCard } from "./notification-honk";
import { renderDiscordPayload, renderSlackPayload } from "./notification-providers";
import { renderNotificationEmail } from "./notification-email";
import type { NotificationActor } from "./notification-access";

const key = Buffer.alloc(32, 7).toString("base64");
const pad = (n: number) => String(n).padStart(2, "0");
/** 2026-12-10 is a Thursday. Weekday daytime 100/h, nights 10/h, weekends 40/h. */
function seasonal(label: string) {
  const day = new Date(label.slice(0, 10) + "T12:00:00Z").getUTCDay(),
    hour = Number(label.slice(11, 13) || 12);
  return day === 0 || day === 6 ? 40 : hour >= 8 && hour < 20 ? 100 : 10;
}
const NOW = Date.parse("2026-12-10T15:07:00Z");
// 15:07 minus the 5 minute ingest lag is 15:02: the last complete hour is 14:00-15:00 on Thursday.
const CURRENT = "2026-12-10 14:00:00";

function fixture() {
  const db = new ControlDatabase(":memory:");
  db.sqlite
    .query("INSERT INTO user(id,name,email,email_verified,image,created_at,updated_at) VALUES (?,?,?,1,NULL,0,0)")
    .run("owner", "Owner", "owner@test.invalid");
  const team = db.createTeam("owner", "Team"),
    site = db.createSite("owner", team.id, "example.test", "UTC"),
    other = db.createSite("owner", team.id, "other.test", "UTC");
  const actor = { userId: "owner" };
  const service = new NotificationService(db, () => key);
  let now = NOW,
    queries: any[] = [],
    sends = 0;
  // The value of the latest complete hour, and when the series starts.
  const control = { current: undefined as number | undefined, from: "2000-01-01" };
  const engine = new NotificationEngine(service, {
    appUrl: "https://evumi.test",
    now: () => now,
    analytics: async (_path: string, raw: any) => {
      queries.push(raw.query);
      const [start, end] = raw.query.date_range as [string, string];
      const dimension = raw.query.dimensions[0] as string;
      const labels: string[] = [];
      const first = new Date(Math.floor(Date.parse(start) / 3600000) * 3600000);
      for (let at = first.getTime(); at <= Date.parse(end); at += dimension === "time:hour" ? 3600000 : 86400000) {
        const d = new Date(at).toISOString();
        labels.push(dimension === "time:hour" ? `${d.slice(0, 10)} ${d.slice(11, 13)}:00:00` : d.slice(0, 10));
      }
      const results = labels
        .filter((l) => l.slice(0, 10) >= control.from)
        .map((l) => ({
          dimensions: [l],
          metrics: [l === CURRENT && control.current !== undefined ? control.current : dimension === "time:hour" ? seasonal(l) : seasonal(l) * 24].map((v) => v),
        }))
        .filter((r) => r.metrics[0]! > 0);
      return {
        results,
        meta: { total_rows: results.length, time_labels: labels },
        query: raw.query,
      };
    },
    queue: {
      teamStatus: async () => ({ legacy: { pending: 0 }, partitions: [] }),
    } as any,
    google: {} as any,
    transport: async () => {
      sends++;
      return { status: 200, body: '{"ok":true}' };
    },
  });
  const channel = service.createChannel(actor, team.id, {
    idempotencyKey: "channel",
    name: "Channel",
    provider: "telegram",
    parameters: { token: "123:secret_token", chatId: "-12345" },
    siteIds: [site.id, other.id],
    status: "active",
  });
  const rule = (config: Record<string, unknown> = {}, as: NotificationActor = actor, siteId = site.id) =>
    service.saveRule(as, team.id, {
      idempotencyKey: crypto.randomUUID(),
      name: "Traffic anomaly",
      config: {
        kind: "anomaly",
        siteIds: [siteId],
        channelIds: [channel.id],
        timezone: "UTC",
        recovery: true,
        ...config,
      },
    });
  const due = (id: string) =>
    db.sqlite
      .query("UPDATE notification_rules SET status='active',last_state='scheduled',next_run_at=? WHERE id=?")
      .run(now, id);
  const state = (id: string) =>
    db.sqlite.query<any, [string]>("SELECT * FROM notification_rules WHERE id=?").get(id);
  const deliveries = () =>
    db.sqlite
      .query<any, []>("SELECT d.id, r.payload FROM notification_deliveries d JOIN notification_runs r ON r.id=d.run_id ORDER BY d.created_at,d.id")
      .all();
  function grant(scopes: string[], siteIds: string[]) {
    db.sqlite.query("INSERT INTO oauthClient(id,clientId,name,redirectUris) VALUES (?,?,?,?)").run("client", "client", "Agent", "[]");
    db.sqlite.query("INSERT INTO mcp_grants VALUES (?,?,?,?,NULL)").run("owner", "client", JSON.stringify(siteIds), now);
    db.sqlite
      .query(
        "INSERT INTO team_mcp_grants(id,team_id,user_id,client_id,site_ids,channel_ids,scopes,authorized_at,expires_at) VALUES (?,?,?,?,?,?,?,?,?)",
      )
      .run("grant", team.id, "owner", "client", JSON.stringify(siteIds), '"*"', JSON.stringify(scopes), now, now + 86400000);
    return { userId: "owner", clientId: "client", scopes } satisfies NotificationActor;
  }
  return {
    db, team, site, other, actor, service, engine, rule, due, state, deliveries, grant, control,
    advance: (ms: number) => { now += ms; },
    get queries() { return queries; },
    get sends() { return sends; },
  };
}

test("contract: anomaly kind, defaults, presets and guards", () => {
  const base = { kind: "anomaly", siteIds: ["s"], channelIds: ["c"] };
  const config = validNotificationRule(base);
  expect(config).toMatchObject({
    kind: "anomaly",
    metric: "visitors",
    anomalyGranularity: "hour",
    anomalyDirection: "both",
    anomalySensitivity: "medium",
    consecutive: 1,
  });
  expect(validNotificationRule({ ...base, consecutive: 5 }).consecutive).toBe(1);
  expect(
    validNotificationRule({ ...base, metric: "pageviews", anomalyGranularity: "day", anomalyDirection: "drop", anomalySensitivity: "high" }),
  ).toMatchObject({ metric: "pageviews", anomalyGranularity: "day", anomalyDirection: "drop", anomalySensitivity: "high" });
  for (const bad of [
    { anomalyGranularity: "week" },
    { anomalyDirection: "up" },
    { anomalySensitivity: "extreme" },
    { anomalySensitivity: 3 },
    { metric: "bounce_rate" },
    { metric: "visits" },
    // Conversions need a goal or an event filter.
    { metric: "events" },
  ])
    expect(() => validNotificationRule({ ...base, ...bad })).toThrow();
  expect(validNotificationRule({ ...base, metric: "events", filters: [["is", "event:name", ["Signup"]]] }).metric).toBe("events");
  // Other kinds are unchanged and carry harmless defaults.
  expect(validNotificationRule({ ...base, kind: "threshold" })).toMatchObject({ consecutive: 2, anomalySensitivity: "medium" });
});

test("learning state: short history sends nothing and is reported", async () => {
  const f = fixture();
  try {
    f.control.from = "2026-11-30";
    const r = f.rule();
    f.due(r.id);
    await f.engine.schedule();
    expect(f.state(r.id).last_state).toBe("learning");
    expect(f.deliveries()).toHaveLength(0);
    expect(f.queries).toHaveLength(1);
  } finally {
    f.db.close();
  }
});

test("one bounded series query per site, native data, local hour buckets", async () => {
  const f = fixture();
  try {
    const r = f.rule({ siteIds: [f.site.id, f.other.id] });
    f.due(r.id);
    await f.engine.schedule();
    expect(f.queries).toHaveLength(2);
    const q = f.queries[0];
    expect(q).toMatchObject({
      metrics: ["visitors"],
      dimensions: ["time:hour"],
      include: { imports: false, time_labels: true },
    });
    expect(q.pagination.limit).toBeLessThanOrEqual(1000);
    // Five weeks of hourly history plus the current window, ending at the ingest lag.
    const [start, end] = q.date_range.map((v: string) => Date.parse(v));
    expect(end).toBe(NOW - 300000 - 1);
    expect((end - start) / 86400000).toBeLessThan(38);
    expect(f.state(r.id).last_state).toBe("healthy");
    expect(f.deliveries()).toHaveLength(0);
  } finally {
    f.db.close();
  }
});

test("a spike alerts once, an ongoing anomaly does not repeat, and recovery sends one message", async () => {
  const f = fixture();
  try {
    const r = f.rule({ cooldownMinutes: 5 });
    f.due(r.id);
    f.control.current = 400;
    await f.engine.schedule();
    expect(f.state(r.id)).toMatchObject({ last_state: "queued", alerting: 1 });
    expect(f.deliveries()).toHaveLength(1);
    const payload = JSON.parse(f.deliveries()[0].payload);
    expect(payload.title ?? "").not.toContain("Recovered");
    const sent = JSON.stringify(payload);
    expect(sent).toContain("400");
    expect(sent).toContain("expected range");
    expect(sent).toContain("previous 5 weeks");
    expect(sent).toContain("medium sensitivity");

    // Still anomalous for the next evaluations, even after the cooldown has passed: no repeat.
    for (let i = 0; i < 4; i++) {
      f.advance(300000);
      f.due(r.id);
      await f.engine.schedule();
    }
    expect(f.state(r.id)).toMatchObject({ last_state: "qualifying", alerting: 1 });
    expect(f.deliveries()).toHaveLength(1);

    // Back to normal: exactly one recovered message, then silence.
    f.control.current = undefined;
    f.advance(300000);
    f.due(r.id);
    await f.engine.schedule();
    expect(f.state(r.id)).toMatchObject({ alerting: 0, consecutive: 0 });
    const list = f.deliveries();
    expect(list).toHaveLength(2);
    expect(JSON.stringify(JSON.parse(list[1].payload))).toContain("back within the expected range");
    f.advance(300000);
    f.due(r.id);
    await f.engine.schedule();
    expect(f.deliveries()).toHaveLength(2);
    expect(f.state(r.id).last_state).toBe("healthy");
  } finally {
    f.db.close();
  }
});

test("a drop alerts, direction spike ignores it, and recovery can be disabled", async () => {
  const f = fixture();
  try {
    const spikeOnly = f.rule({ anomalyDirection: "spike" }),
      drop = f.rule({ anomalyDirection: "drop", recovery: false });
    f.due(spikeOnly.id);
    f.due(drop.id);
    f.control.current = 3;
    await f.engine.schedule();
    await f.engine.schedule();
    expect(f.state(spikeOnly.id).last_state).toBe("healthy");
    expect(f.state(drop.id)).toMatchObject({ last_state: "queued", alerting: 1 });
    expect(f.deliveries()).toHaveLength(1);
    expect(JSON.stringify(JSON.parse(f.deliveries()[0].payload))).toContain("below the expected range");
    f.control.current = undefined;
    f.advance(300000);
    f.due(drop.id);
    await f.engine.schedule();
    // No recovery message was requested; the episode still ends.
    expect(f.state(drop.id).alerting).toBe(0);
    expect(f.deliveries()).toHaveLength(1);
  } finally {
    f.db.close();
  }
});

test("while history is too short the alert state is held, never recovered", async () => {
  const f = fixture();
  try {
    const r = f.rule();
    f.due(r.id);
    f.control.current = 400;
    await f.engine.schedule();
    expect(f.state(r.id).alerting).toBe(1);
    // The baseline becomes unusable (history disappears): no false recovery.
    f.control.from = "2026-12-09";
    f.advance(300000);
    f.due(r.id);
    await f.engine.schedule();
    expect(f.state(r.id)).toMatchObject({ alerting: 1, last_state: "learning" });
    expect(f.deliveries()).toHaveLength(1);
  } finally {
    f.db.close();
  }
});

test("daily granularity compares yesterday with the same weekday", async () => {
  const f = fixture();
  try {
    const r = f.rule({ anomalyGranularity: "day", minVisitors: 20 });
    f.due(r.id);
    await f.engine.schedule();
    expect(f.queries[0].dimensions).toEqual(["time:day"]);
    expect(f.state(r.id).last_state).toBe("healthy");
  } finally {
    f.db.close();
  }
});

test("authorization: grants are limited to their sites and scopes, and revoked ownership pauses the rule", async () => {
  const f = fixture();
  try {
    const agent = f.grant(
      ["analytics:read", "notifications:read", "notifications:write", "notifications:send"],
      [f.site.id],
    );
    expect(() => f.rule({}, agent, f.other.id)).toThrow();
    const created = f.rule({}, agent);
    expect(created.config.kind).toBe("anomaly");
    // A config-only grant can save a draft but not activate an anomaly rule.
    const writeOnly = { ...agent, scopes: ["notifications:read", "notifications:write"] };
    expect(() =>
      f.service.saveRule(writeOnly, f.team.id, { idempotencyKey: "x", name: "A", status: "active", config: created.config }),
    ).toThrow();
    // Deleting the grant's OAuth client revokes authorization; the schedule pauses instead of evaluating.
    const active = f.service.saveRule(agent, f.team.id, { version: created.version, status: "active" }, created.id);
    f.db.sqlite.query("DELETE FROM oauthClient WHERE clientId='client'").run();
    expect(f.state(active.id)).toMatchObject({ status: "paused", last_state: "authorization_revoked" });
    f.advance(300000);
    await f.engine.schedule();
    expect(f.queries).toHaveLength(0);
  } finally {
    f.db.close();
  }
});

test("messages: one plain sentence in both languages, and every channel card carries it", () => {
  const anomaly = {
    state: "spike" as const,
    observed: 412,
    expected: 150,
    low: 120,
    high: 210,
    deviation: 174.7,
    samples: 5,
    weeks: 5,
    label: "2026-12-10 14:00:00",
    granularity: "hour" as const,
    direction: "both" as const,
    sensitivity: "medium" as const,
  };
  const en = anomalySentence("en", "visitors", anomaly);
  expect(en).toBe(
    "Visitors totaled 412 in the last complete hour (2026-12-10 14:00), above the expected range of 120–210 (median of this hour of the week over the previous 5 weeks; medium sensitivity).",
  );
  const zh = anomalySentence("zh", "visitors", anomaly);
  expect(zh).toContain("412");
  expect(zh).toContain("120–210");
  expect(zh).toContain("过去 5 周");
  expect(zh).toContain("灵敏度：中");
  expect(anomalySentence("en", "events", { ...anomaly, state: "drop", observed: 1 })).toContain("Conversions");
  expect(anomalySentence("en", "visitors", { ...anomaly, state: "learning", samples: 1 })).toStartWith("Learning");
  expect(anomalySentence("en", "visitors", { ...anomaly, state: "normal" }, true)).toContain("back within the expected range");

  const message = {
    schemaVersion: 1 as const,
    title: "Traffic anomaly",
    text: `example.test\n${en}`,
    reportUrl: "https://evumi.test/example.test",
    observedAt: NOW,
    data: {
      kind: "anomaly",
      language: "en",
      sites: [
        {
          siteId: "s",
          domain: "example.test",
          timezone: "UTC",
          start: NOW - 3900000,
          end: NOW - 300000,
          values: { visitors: 412 },
          comparison: { metrics: ["visitors"], results: [{ deltas: [{ change: 174.7, unit: "percent" }] }] },
        },
      ],
      alert: { metric: "visitors", operator: "above", threshold: 1, windowMinutes: 60, recovered: false, values: { s: 174.7 }, summary: en },
    },
  };
  const honk = renderHonkCard(message as any);
  expect(honk.html).toContain("Anomaly alert");
  expect(honk.html).toContain("expected range of 120–210");
  expect(honk.html).toContain("vs expected");
  const slack = JSON.stringify(renderSlackPayload(message as any));
  expect(slack).toContain("expected range of 120–210");
  expect(slack).toContain("vs expected");
  const discord = JSON.stringify(renderDiscordPayload(message as any));
  expect(discord).toContain("expected range of 120–210");
  expect(discord).toContain("vs expected");
  expect(renderNotificationEmail(message as any).text ?? message.text).toContain("expected range");
});
