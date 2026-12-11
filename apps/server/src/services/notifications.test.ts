import { test, expect } from "bun:test";
import { ControlDatabase, deleteSiteControl } from "@evumi/db";
import { validNotificationRule, statsDayStart } from "@evumi/shared";
import { NotificationService } from "./notifications";
import { NotificationEngine } from "./notification-engine";
import {
  publicNotificationAddress,
  sendNotification,
  NotificationTransportError,
  webhookHeaders,
} from "./notification-providers";
import { nextNotificationOccurrence } from "./notification-schedule";
import { revokeTeamGrant, type NotificationActor } from "./notification-access";
import { previousAnalyticsRange, metricDelta } from "./analytics-query";

const key = Buffer.alloc(32, 7).toString("base64");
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
  let now = Date.now(),
    calls = 0,
    backlog = false;
  // Visitor-like values for the next analytics calls, in order; then 12.
  const series: number[] = [];
  const engine = new NotificationEngine(service, {
    appUrl: "https://evumi.test",
    now: () => now,
    analytics: async (_path, raw: any) => ({
      results: [
        {
          dimensions: [],
          metrics: ((value) =>
            raw.query.metrics.map((m: string) =>
              m === "bounce_rate" ? 20 : value,
            ))(series.length ? series.shift()! : 12),
        },
      ],
      meta: { total_rows: 1 },
      query: raw.query,
    }),
    queue: {
      teamStatus: async () => ({
        legacy: { pending: 0 },
        partitions: [{ pending: backlog ? 1 : 0 }],
      }),
    } as any,
    google: {} as any,
    transport: async () => {
      calls++;
      return {
        status: 200,
        body: JSON.stringify({ ok: true, result: { message_id: 1 } }),
      };
    },
  });
  const channel = (name = "Channel") =>
    service.createChannel(actor, team.id, {
      idempotencyKey: name,
      name,
      provider: "telegram",
      parameters: { token: "123:secret_token", chatId: "-12345" },
      siteIds: [site.id],
      status: "active",
    });
  const rule = (channelId: string) =>
    service.saveRule(actor, team.id, {
      idempotencyKey: crypto.randomUUID(),
      name: "Daily report",
      config: {
        kind: "daily",
        siteIds: [site.id],
        channelIds: [channelId],
        timezone: "UTC",
      },
    });
  function grant() {
    const now = Date.now();
    db.sqlite
      .query(
        "INSERT INTO oauthClient(id,clientId,name,redirectUris) VALUES (?,?,?,?)",
      )
      .run("client", "client", "Agent", "[]");
    db.sqlite
      .query("INSERT INTO mcp_grants VALUES (?,?,?,?,NULL)")
      .run("owner", "client", JSON.stringify([site.id]), now);
    db.sqlite
      .query(
        "INSERT INTO team_mcp_grants(id,team_id,user_id,client_id,site_ids,channel_ids,scopes,authorized_at,expires_at) VALUES (?,?,?,?,?,?,?,?,?)",
      )
      .run(
        "grant",
        team.id,
        "owner",
        "client",
        JSON.stringify([site.id]),
        '"*"',
        JSON.stringify([
          "analytics:read",
          "notifications:read",
          "notifications:write",
          "notifications:send",
          "notifications:credentials:write",
        ]),
        now,
        now + 86400000,
      );
    return {
      userId: "owner",
      clientId: "client",
      scopes: [
        "analytics:read",
        "notifications:read",
        "notifications:write",
        "notifications:send",
        "notifications:credentials:write",
      ],
    } satisfies NotificationActor;
  }
  return {
    db,
    team,
    site,
    other,
    actor,
    service,
    engine,
    channel,
    rule,
    grant,
    get calls() {
      return calls;
    },
    advance: (ms: number) => {
      now += ms;
    },
    series,
    backlog: (value = true) => {
      backlog = value;
    },
    now: () => now,
  };
}
test("channels are idempotent, credentials are sealed and only explicit changes replace fields", () => {
  const f = fixture();
  try {
    const c = f.channel();
    expect(f.channel().id).toBe(c.id);
    expect(JSON.stringify(c)).not.toContain("secret_token");
    const stored = f.db.sqlite
      .query<any, []>("SELECT * FROM notification_credentials")
      .get();
    expect(stored.ciphertext).not.toContain("secret_token");
    const updated = f.service.updateChannel(f.actor, f.team.id, c.id, {
      version: c.version,
      parameters: { threadId: 27 },
    });
    expect(updated.parameters).toEqual({ chatId: "-12345", threadId: 27 });
    expect(() =>
      f.service.updateChannel(f.actor, f.team.id, c.id, {
        version: c.version,
        name: "stale",
      }),
    ).toThrow("changed");
    const before = f.service.credential(f.team.id, c.credentialId);
    f.service.rotateCredential(f.actor, f.team.id, c.credentialId, {
      version: before.version,
      parameters: { token: "456:new_secret" },
    });
    expect(
      f.service.credentialParameters(
        f.service.credential(f.team.id, c.credentialId),
      ).token,
    ).toBe("456:new_secret");
  } finally {
    f.db.close();
  }
});
test("MCP readonly, configuration-only and restricted site/channel grants cannot send or leak histories", () => {
  const f = fixture();
  try {
    const a = f.grant(),
      c = f.channel(),
      r = f.rule(c.id);
    expect(() =>
      f.service.updateChannel(
        { ...a, scopes: ["notifications:read"] },
        f.team.id,
        c.id,
        { version: c.version, name: "bad" },
      ),
    ).toThrow("permissions");
    expect(() =>
      f.service.saveRule(
        { ...a, scopes: ["notifications:write"] },
        f.team.id,
        { version: r.version, status: "active" },
        r.id,
      ),
    ).toThrow("permissions");
    const hidden = f.service.createChannel(f.actor, f.team.id, {
      idempotencyKey: "hidden",
      name: "Other site",
      provider: "telegram",
      parameters: { token: "123:secret", chatId: "-1" },
      siteIds: [f.other.id],
    });
    expect(f.service.list(a, f.team.id, "channels").total).toBe(1);
    expect(() => f.service.getChannel(a, f.team.id, hidden.id)).toThrow(
      "outside",
    );
    f.db.sqlite
      .query("UPDATE team_mcp_grants SET channel_ids='[]' WHERE id='grant'")
      .run();
    expect(() =>
      f.service.createChannel(a, f.team.id, {
        idempotencyKey: "blocked",
        name: "No",
        provider: "bark",
        parameters: { deviceKey: "x" },
        siteIds: [f.site.id],
      }),
    ).toThrow("outside");
  } finally {
    f.db.close();
  }
});
test("durable test outbox survives duplicate dispatch, pauses and revocation; tests contain no analytics", async () => {
  const f = fixture();
  try {
    const a = f.grant(),
      c = f.channel();
    const queued = f.engine.test(a, f.team.id, {
      channelId: c.id,
      idempotencyKey: "test",
    });
    expect(
      f.engine.test(a, f.team.id, { channelId: c.id, idempotencyKey: "test" }),
    ).toEqual(queued);
    await f.engine
      .dispatch({
        enqueue: async () => {
          throw new Error("Redis unavailable");
        },
      })
      .catch(() => {});
    expect(
      f.service.delivery(a, f.team.id, queued.deliveryIds[0]!).status,
    ).toBe("queued");
    await Promise.all([
      f.engine.deliver(queued.deliveryIds[0]!),
      f.engine.deliver(queued.deliveryIds[0]!),
    ]);
    expect(f.calls).toBe(1);
    expect(
      f.service.delivery(a, f.team.id, queued.deliveryIds[0]!, true).payload
        .data,
    ).toEqual({ test: true });
    const second = f.engine.test(a, f.team.id, {
      channelId: c.id,
      idempotencyKey: "second",
    });
    revokeTeamGrant(f.db, "owner", f.team.id, "grant");
    await f.engine.deliver(second.deliveryIds[0]!);
    expect(f.calls).toBe(1);
    expect(
      f.service.delivery(f.actor, f.team.id, second.deliveryIds[0]!).status,
    ).toBe("skipped");
  } finally {
    f.db.close();
  }
});
test("preview/send uses fixed version snapshots, stale credentials cancel delivery, delayed intake is not zero", async () => {
  const f = fixture();
  try {
    const c = f.channel(),
      r = f.rule(c.id),
      p = await f.engine.preview(f.actor, f.team.id, r.id);
    const send = f.engine.sendPreview(f.actor, f.team.id, {
      previewId: p.id,
      idempotencyKey: "send",
    });
    f.service.rotateCredential(f.actor, f.team.id, c.credentialId, {
      version: 1,
      parameters: { token: "456:rotated" },
    });
    await f.engine.deliver(send.deliveryIds[0]!);
    expect(f.calls).toBe(0);
    expect(
      f.service.delivery(f.actor, f.team.id, send.deliveryIds[0]!).errorCode,
    ).toBe("channel_changed");
    expect(() =>
      f.engine.sendPreview(f.actor, f.team.id, {
        previewId: p.id,
        idempotencyKey: "send-again",
      }),
    ).toThrow("stale");
    f.backlog();
    await expect(f.engine.preview(f.actor, f.team.id, r.id)).rejects.toThrow(
      "deferred",
    );
  } finally {
    f.db.close();
  }
});
test("provider business errors, retry-after, signatures and ambiguous receipts", async () => {
  const message = {
    schemaVersion: 1 as const,
    title: "Report",
    text: "12 visitors",
    reportUrl: "https://example.test",
    data: {},
    observedAt: 0,
  };
  const telegram = { token: "123:secret", chatId: "-1" };
  expect(
    (
      await sendNotification("telegram", telegram, message, "id", async () => ({
        status: 200,
        body: '{"ok":false,"error_code":400}',
      }))
    ).status,
  ).toBe("failed");
  expect(
    (
      await sendNotification("telegram", telegram, message, "id", async () => ({
        status: 429,
        body: '{"parameters":{"retry_after":120}}',
      }))
    ).retryAfterMs,
  ).toBe(120000);
  expect(
    (
      await sendNotification("telegram", telegram, message, "id", async () => {
        throw new NotificationTransportError("timeout", true);
      })
    ).status,
  ).toBe("ambiguous");
  for (const status of [502, 504]) {
    expect((await sendNotification("telegram", telegram, message, "id", async () => ({
      status, body: "gateway unavailable",
    }))).status).toBe("ambiguous");
    expect((await sendNotification("webhook", { url: "https://example.test/hook", signingSecret: "whsec_" + key }, message, "id", async () => ({
      status, body: "gateway unavailable",
    }))).status).toBe("retrying");
  }
  const secret = "whsec_" + key;
  await sendNotification(
    "webhook",
    { url: "https://example.test/hook", signingSecret: secret },
    message,
    "stable-id",
    async (_url, body, headers) => {
      expect(headers).toMatchObject(
        webhookHeaders(secret, "stable-id", "1", body),
      );
      return { status: 204, body: "" };
    },
    1000,
  );
  expect(
    (
      await sendNotification(
        "feishu",
        {
          url: "https://open.feishu.cn/open-apis/bot/v2/hook/id",
          signingSecret: "key",
        },
        message,
        "id",
        async (_url, body) => {
          expect(JSON.parse(body).sign).toBeTruthy();
          return { status: 200, body: '{"code":0}' };
        },
      )
    ).status,
  ).toBe("accepted");
  expect(
    (
      await sendNotification(
        "bark",
        { deviceKey: "secret" },
        message,
        "id",
        async (url, body) => {
          expect(url).toBe("https://api.day.app/push");
          expect(JSON.parse(body).device_key).toBe("secret");
          return { status: 200, body: '{"code":200}' };
        },
      )
    ).status,
  ).toBe("accepted");
});
test("notification egress blocks private, metadata, mapped, documentation and multicast addresses", () => {
  for (const ip of [
    "127.0.0.1",
    "10.1.2.3",
    "169.254.169.254",
    "100.100.100.200",
    "192.168.1.1",
    "::1",
    "::ffff:127.0.0.1",
    "fc00::1",
    "fe80::1",
    "2001:db8::1",
    "224.0.0.1",
  ])
    expect(publicNotificationAddress(ip)).toBe(false);
  expect(publicNotificationAddress("1.1.1.1")).toBe(true);
  expect(publicNotificationAddress("2606:4700:4700::1111")).toBe(true);
});
test("schedules handle DST gaps and folds once and comparisons preserve full calendar days", () => {
  const config = validNotificationRule({
    kind: "daily",
    siteIds: ["s"],
    channelIds: ["c"],
    timezone: "America/New_York",
    hour: 2,
    minute: 30,
  });
  expect(
    new Date(
      nextNotificationOccurrence(config, Date.parse("2026-03-08T00:00:00Z")),
    ).toISOString(),
  ).toBe("2026-03-08T07:00:00.000Z");
  const fold = { ...config, hour: 1, minute: 30 };
  expect(
    new Date(
      nextNotificationOccurrence(fold, Date.parse("2026-11-01T00:00:00Z")),
    ).toISOString(),
  ).toBe("2026-11-01T05:30:00.000Z");
  expect(
    new Date(
      nextNotificationOccurrence(fold, Date.parse("2026-11-01T05:30:00Z")),
    ).toISOString(),
  ).toBe("2026-11-02T06:30:00.000Z");
  const current = {
    start: statsDayStart("2026-03-08", config.timezone),
    end: statsDayStart("2026-03-09", config.timezone),
  };
  const previous = previousAnalyticsRange(current, config.timezone);
  expect(previous.end).toBe(current.start);
  expect(previous.end - previous.start).toBe(86400000);
  expect(metricDelta("bounce_rate", 35, 30).change).toBe(5);
  expect(metricDelta("visitors", 4, 0).change).toBeNull();
});

test("credential references cannot cross site grants and MCP edits remain bound to the editing grant", () => {
  const f = fixture();
  try {
    const actor = f.grant(),
      hidden = f.service.createChannel(f.actor, f.team.id, {
        idempotencyKey: "hidden",
        name: "Hidden",
        provider: "telegram",
        siteIds: [f.other.id],
        parameters: { token: "1:hidden", chatId: "-1" },
      });
    expect(() =>
      f.service.createChannel(actor, f.team.id, {
        idempotencyKey: "copy",
        name: "Copy",
        provider: "telegram",
        credentialId: hidden.credentialId,
        siteIds: [f.site.id],
        parameters: { chatId: "-2" },
      }),
    ).toThrow("outside");
    const c = f.channel(),
      r = f.rule(c.id);
    const updated = f.service.saveRule(
      actor,
      f.team.id,
      { version: r.version, status: "active" },
      r.id,
    );
    expect(updated.grantId).toBe("grant");
    revokeTeamGrant(f.db, "owner", f.team.id, "grant");
    expect(f.service.rule(f.team.id, r.id).status).toBe("paused");
  } finally {
    f.db.close();
  }
});
test("schedule retries keep a summary's original date across midnight and create only one outbox", async () => {
  const f = fixture();
  try {
    const c = f.channel(),
      r = f.rule(c.id),
      at = Date.parse("2026-10-19T23:59:00Z");
    f.advance(at - f.now());
    f.db.sqlite
      .query(
        "UPDATE notification_rules SET status='active',last_state='scheduled',next_run_at=? WHERE id=?",
      )
      .run(at, r.id);
    f.backlog();
    await f.engine.schedule();
    expect(
      f.db.sqlite
        .query<any, []>("SELECT occurrence_at FROM notification_rules")
        .get().occurrence_at,
    ).toBe(at);
    f.advance(360000);
    f.backlog(false);
    await Promise.all([f.engine.schedule(), f.engine.schedule()]);
    const rows = f.db.sqlite
      .query<any, []>("SELECT * FROM notification_runs")
      .all();
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0].payload).data.sites[0].start).toBe(
      Date.parse("2026-10-18T00:00:00Z"),
    );
    await f.engine.schedule();
    expect(
      f.db.sqlite
        .query<any, []>("SELECT count(*) n FROM notification_deliveries")
        .get().n,
    ).toBe(1);
  } finally {
    f.db.close();
  }
});
test("test rate limits, lost worker receipts and manual retry retain stable delivery identity", async () => {
  const f = fixture();
  try {
    const c = f.channel();
    for (let i = 0; i < 3; i++)
      f.engine.test(f.actor, f.team.id, {
        channelId: c.id,
        idempotencyKey: String(i),
      });
    expect(() =>
      f.engine.test(f.actor, f.team.id, {
        channelId: c.id,
        idempotencyKey: "four",
      }),
    ).toThrow("limit");
    const d = f.db.sqlite
      .query<any, []>("SELECT id FROM notification_deliveries LIMIT 1")
      .get();
    f.db.sqlite
      .query(
        "UPDATE notification_deliveries SET status='sending',lease_until=? WHERE id=?",
      )
      .run(f.now() - 1, d.id);
    await f.engine.dispatch({ enqueue: async () => {} });
    expect(f.service.delivery(f.actor, f.team.id, d.id).status).toBe(
      "ambiguous",
    );
    expect(() =>
      f.engine.retry(f.actor, f.team.id, d.id, { idempotencyKey: "retry" }),
    ).toThrow("DuplicateRisk");
    expect(
      f.engine.retry(f.actor, f.team.id, d.id, {
        idempotencyKey: "retry",
        acceptDuplicateRisk: true,
      }).id,
    ).toBe(d.id);
    await f.engine.deliver(d.id);
    expect(f.calls).toBe(1);
    expect(f.service.delivery(f.actor, f.team.id, d.id).status).toBe(
      "accepted",
    );
  } finally {
    f.db.close();
  }
});
test("alert deferrals keep streaks, outages alert on baseline samples and permanent errors pause", async () => {
  const f = fixture();
  try {
    const c = f.channel(),
      at = Date.parse("2026-10-20T10:00:00Z");
    f.advance(at - f.now());
    const r = f.service.saveRule(f.actor, f.team.id, {
      idempotencyKey: "outage",
      name: "Outage",
      config: {
        kind: "threshold",
        siteIds: [f.site.id],
        channelIds: [c.id],
        timezone: "UTC",
        metric: "visitors",
        operator: "below",
        threshold: 5,
      },
    });
    f.db.sqlite
      .query(
        "UPDATE notification_rules SET status='active',last_state='scheduled',next_run_at=? WHERE id=?",
      )
      .run(at, r.id);
    const state = () =>
      f.db.sqlite
        .query<any, [string]>(
          "SELECT status,consecutive,last_state FROM notification_rules WHERE id=?",
        )
        .get(r.id);
    const deliveries = () =>
      f.db.sqlite
        .query<any, []>("SELECT count(*) n FROM notification_deliveries")
        .get().n;
    // Zero current visitors is below the sample minimum, but the baseline had traffic.
    f.series.push(0, 12);
    await f.engine.schedule();
    expect(state()).toMatchObject({ consecutive: 1, last_state: "qualifying" });
    f.advance(300000);
    f.backlog();
    await f.engine.schedule();
    expect(state()).toMatchObject({
      consecutive: 1,
      last_state: "evaluation_deferred",
    });
    f.advance(300000);
    f.backlog(false);
    f.series.push(0, 12);
    await f.engine.schedule();
    expect(state()).toMatchObject({ consecutive: 2, last_state: "queued" });
    expect(deliveries()).toBe(1);
    f.db.sqlite
      .query("UPDATE notification_channels SET status='paused' WHERE id=?")
      .run(c.id);
    f.advance(1800000);
    f.series.push(0, 12);
    await f.engine.schedule();
    expect(state()).toMatchObject({
      status: "paused",
      last_state: "configuration_invalid",
    });
    expect(() =>
      f.service.saveRule(
        f.actor,
        f.team.id,
        { status: "active", version: r.version },
        r.id,
      ),
    ).toThrow("Enable the notification channel");
  } finally {
    f.db.close();
  }
});
test("idempotent retry replays, channel limits spare team budget and deleted clients pause their rules", async () => {
  const f = fixture();
  try {
    const c = f.channel();
    const sent = f.engine.test(f.actor, f.team.id, {
      channelId: c.id,
      idempotencyKey: "test",
    });
    const id = sent.deliveryIds[0]!;
    f.db.sqlite
      .query("UPDATE notification_deliveries SET status='failed' WHERE id=?")
      .run(id);
    const retry = { idempotencyKey: "retry" };
    expect(f.engine.retry(f.actor, f.team.id, id, retry).status).toBe("queued");
    expect(f.engine.retry(f.actor, f.team.id, id, retry).status).toBe("queued");
    const window = Math.floor(f.now() / 60000);
    f.db.sqlite
      .query("INSERT INTO notification_rate_usage VALUES (?,?,10)")
      .run(`channel:${c.id}`, window);
    await f.engine.deliver(id);
    expect(f.service.delivery(f.actor, f.team.id, id).errorCode).toBe(
      "local_rate_limited",
    );
    expect(
      f.db.sqlite
        .query<any, [string, number]>(
          "SELECT count FROM notification_rate_usage WHERE bucket=? AND window=?",
        )
        .get(`team:${f.team.id}`, window),
    ).toBeNull();
    const agent = f.grant();
    const rule = f.service.saveRule(agent, f.team.id, {
      idempotencyKey: "agent-rule",
      name: "Agent report",
      status: "active",
      config: {
        kind: "daily",
        siteIds: [f.site.id],
        channelIds: [c.id],
        timezone: "UTC",
      },
    });
    f.db.sqlite.query("DELETE FROM oauthClient WHERE clientId='client'").run();
    expect(
      f.db.sqlite
        .query<any, [string]>(
          "SELECT status,grant_id,last_state FROM notification_rules WHERE id=?",
        )
        .get(rule.id),
    ).toEqual({
      status: "paused",
      grant_id: null,
      last_state: "authorization_revoked",
    });
  } finally {
    f.db.close();
  }
});

test("paused notification rules emptied by site deletion can be archived cleanly without adding sites", () => {
  const f = fixture();
  try {
    const c = f.channel();
    const r = f.rule(c.id);
    deleteSiteControl(f.db, f.site.id);

    const paused = f.service.rule(f.team.id, r.id);
    expect(paused.status).toBe("paused");
    expect(paused.lastState).toBe("site_deleted");
    expect(paused.config.siteIds).toEqual([]);

    // Re-activating without configuring a site is still rejected with 400.
    expect(() =>
      f.service.saveRule(
        f.actor,
        f.team.id,
        { status: "active", version: paused.version },
        r.id,
      ),
    ).toThrow("siteIds");

    // Archiving the paused empty rule succeeds cleanly.
    const archived = f.service.saveRule(
      f.actor,
      f.team.id,
      { status: "archived", version: paused.version },
      r.id,
    );
    expect(archived.status).toBe("archived");
  } finally {
    f.db.close();
  }
});

test("schedules and queued deliveries keep running when the team requires two-factor authentication and the rule's author has not enrolled", async () => {
  const f = fixture();
  try {
    const c = f.channel(),
      r = f.rule(c.id),
      at = Date.parse("2026-10-19T23:59:00Z");
    f.advance(at - f.now());
    f.db.sqlite
      .query(
        "UPDATE notification_rules SET status='active',last_state='scheduled',next_run_at=? WHERE id=?",
      )
      .run(at, r.id);
    // A sign-in policy: the author is refused in the console from now on.
    f.db.sqlite.query("UPDATE teams SET require_two_factor=1 WHERE id=?").run(f.team.id);
    expect(() => f.service.authorize(f.actor, f.team.id, ["notifications:read"])).toThrow("requires two-factor authentication");
    await expect(f.engine.preview(f.actor, f.team.id, r.id)).rejects.toThrow("requires two-factor authentication");
    // Nobody signs in for a schedule or a queued delivery; both still run for the rule.
    await f.engine.schedule();
    const runs = f.db.sqlite.query<{ status: string }, []>("SELECT status FROM notification_runs").all();
    expect(runs).toHaveLength(1);
    const delivery = f.db.sqlite.query<{ id: string }, []>("SELECT id FROM notification_deliveries").get()!;
    await f.engine.deliver(delivery.id);
    expect(f.calls).toBe(1);
    expect(f.db.sqlite.query<{ status: string }, [string]>("SELECT status FROM notification_deliveries WHERE id=?").get(delivery.id)!.status).toBe("accepted");
    // The exemption ends with the work: the console still refuses the author.
    expect(() => f.service.authorize(f.actor, f.team.id, ["notifications:read"])).toThrow("requires two-factor authentication");
  } finally {
    f.db.close();
  }
});
