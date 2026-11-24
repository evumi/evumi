import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ControlDatabase, notificationOwnershipVersion } from "@evumi/db";
import { notificationMigration } from "../../../../packages/db/src/notifications";
import { NotificationService } from "./notifications";
import { NotificationEngine } from "./notification-engine";
import {
  NotificationTransportError,
  type ProviderResponse,
} from "./notification-providers";

function fixture(db = new ControlDatabase(":memory:")) {
  db.sqlite
    .query("INSERT INTO user(id,name,email,email_verified,image,created_at,updated_at) VALUES (?,?,?,1,NULL,0,0)")
    .run("owner", "Owner", "owner@test.invalid");
  const team = db.createTeam("owner", "Team");
  const site = db.createSite("owner", team.id, "example.test", "UTC");
  const actor = { userId: "owner" };
  const service = new NotificationService(db, () =>
    Buffer.alloc(32, 7).toString("base64"),
  );
  let now = Date.now() - 3600000,
    queries = 0,
    sends = 0,
    queryAdvance = 0,
    intakeReady = true;
  const outcomes: (ProviderResponse | Error)[] = [];
  const series: (number | null)[] = [];
  const options = {
    appUrl: "https://evumi.test",
    now: () => now,
    analytics: async (_path: string, raw: any) => {
      queries++;
      now += queryAdvance;
      const value = series.length ? series.shift() : 12;
      return {
        results: [
          { dimensions: [], metrics: raw.query.metrics.map(() => value) },
        ],
        meta: { total_rows: 1 },
        query: raw.query,
      };
    },
    queue: {
      teamStatus: async () => ({
        legacy: { pending: intakeReady ? 0 : 1 },
        partitions: [],
      }),
    } as any,
    google: {} as any,
    transport: async () => {
      sends++;
      const outcome = outcomes.shift();
      if (outcome instanceof Error) throw outcome;
      if (outcome) return outcome;
      return { status: 200, body: '{"ok":true}' };
    },
  };
  const engine = new NotificationEngine(service, options);
  const channel = service.createChannel(actor, team.id, {
    idempotencyKey: "channel",
    name: "Channel",
    provider: "telegram",
    parameters: { token: "123:secret_token", chatId: "-12345" },
    siteIds: [site.id],
    status: "active",
  });
  const rule = (config: Record<string, unknown> = {}) =>
    service.saveRule(actor, team.id, {
      idempotencyKey: crypto.randomUUID(),
      name: "Report",
      config: {
        kind: "daily",
        siteIds: [site.id],
        channelIds: [channel.id],
        timezone: "UTC",
        ...config,
      },
    });
  const due = (id: string, at = now) =>
    db.sqlite
      .query(
        "UPDATE notification_rules SET status='active',last_state='scheduled',next_run_at=? WHERE id=?",
      )
      .run(at, id);
  const state = (id: string) =>
    db.sqlite
      .query<any, [string]>("SELECT * FROM notification_rules WHERE id=?")
      .get(id);
  const grant = () => {
    db.sqlite
      .query(
        "INSERT INTO oauthClient(id,clientId,redirectUris) VALUES ('client','client','[]')",
      )
      .run();
    db.sqlite
      .query(
        "INSERT INTO team_mcp_grants(id,team_id,user_id,client_id,site_ids,channel_ids,scopes,authorized_at,expires_at) VALUES ('grant',?,'owner','client',?,'\"*\"','[]',?,?)",
      )
      .run(team.id, JSON.stringify([site.id]), now, now + 86400000);
  };
  return {
    db,
    team,
    site,
    actor,
    service,
    engine,
    restart: () => new NotificationEngine(service, options),
    setIntakeReady(value: boolean) {
      intakeReady = value;
    },
    rule,
    due,
    state,
    grant,
    series,
    outcomes,
    channel,
    get now() {
      return now;
    },
    advance(ms: number) {
      now += ms;
    },
    slowQueries(ms: number) {
      queryAdvance = ms;
    },
    get queries() {
      return queries;
    },
    get sends() {
      return sends;
    },
  };
}

test("expired summary occurrence does not query or enqueue and delayed delivery expires against occurrence", async () => {
  const f = fixture();
  try {
    const expired = f.rule();
    f.due(expired.id, f.now - 86400000);
    await f.engine.schedule();
    expect(f.queries).toBe(0);
    expect(f.state(expired.id).last_state).toBe("occurrence_expired");
    expect(
      f.db.sqlite.query("SELECT * FROM notification_runs").all(),
    ).toHaveLength(0);
    const delayed = f.rule();
    f.due(delayed.id, f.now - 86400000 + 1000);
    await f.engine.schedule();
    const delivery = f.db.sqlite
      .query<any, []>("SELECT * FROM notification_deliveries")
      .get();
    expect(delivery).toBeTruthy();
    f.advance(1000);
    await f.engine.deliver(delivery.id);
    expect(f.sends).toBe(0);
    expect(f.service.delivery(f.actor, f.team.id, delivery.id).errorCode).toBe(
      "report_expired",
    );
  } finally {
    f.db.close();
  }
});

test("summary expiring during analytics is not enqueued", async () => {
  const f = fixture();
  try {
    const r = f.rule();
    f.due(r.id, f.now - 86400000 + 1000);
    f.slowQueries(1000);
    await f.engine.schedule();
    expect(f.queries).toBeGreaterThan(0);
    expect(f.state(r.id).last_state).toBe("occurrence_expired");
    expect(
      f.db.sqlite.query("SELECT * FROM notification_runs").all(),
    ).toHaveLength(0);
  } finally {
    f.db.close();
  }
});

test("unavailable intake preserves alert state instead of emitting false recovery", async () => {
  const f = fixture();
  try {
    const r = f.rule({
      kind: "threshold",
      operator: "below",
      threshold: 5,
      consecutive: 1,
      recovery: true,
    });
    f.due(r.id);
    f.series.push(0, 12);
    await f.engine.schedule();
    expect(f.state(r.id).alerting).toBe(1);
    f.advance(300000);
    f.setIntakeReady(false);
    await f.engine.schedule();
    expect(f.state(r.id)).toMatchObject({
      alerting: 1,
      consecutive: 1,
      last_state: "evaluation_deferred",
    });
    expect(
      f.db.sqlite.query("SELECT * FROM notification_deliveries").all(),
    ).toHaveLength(1);
  } finally {
    f.db.close();
  }
});

for (const kind of ["threshold", "change"] as const)
  test(`${kind} outage completes its streak across rolling zero baselines and process restart`, async () => {
    const f = fixture();
    try {
      const rule = f.rule({
        kind,
        operator: "below",
        metric: "visitors",
        threshold: kind === "change" ? -50 : 1,
        windowMinutes: 5,
        minVisitors: 10,
        consecutive: 2,
        recovery: true,
      });
      f.due(rule.id);
      f.series.push(0, 12);
      await f.engine.schedule();
      expect(f.state(rule.id).consecutive).toBe(1);
      f.advance(300000);
      f.series.push(0, 0);
      await f.restart().schedule();
      expect(f.state(rule.id)).toMatchObject({
        consecutive: 2,
        alerting: 1,
        last_state: "queued",
      });
      expect(
        f.db.sqlite.query("SELECT * FROM notification_deliveries").all(),
      ).toHaveLength(1);

      // A genuine recovery clears the held baseline. A later unproven zero is not an outage.
      f.advance(300000);
      f.series.push(12, 0);
      await f.engine.schedule();
      expect(f.state(rule.id)).toMatchObject({ consecutive: 0, alerting: 0 });
      expect(
        f.db.sqlite.query("SELECT * FROM notification_deliveries").all(),
      ).toHaveLength(2);
      f.advance(300000);
      f.series.push(0, 0);
      await f.restart().schedule();
      expect(f.state(rule.id)).toMatchObject({
        consecutive: 0,
        alerting: 0,
        last_state: "evaluation_deferred",
      });
      expect(
        f.db.sqlite.query("SELECT * FROM notification_deliveries").all(),
      ).toHaveLength(2);
    } finally {
      f.db.close();
    }
  });

test("a new rule version cannot inherit old outage evidence", async () => {
  const f = fixture();
  try {
    const rule = f.rule({
      kind: "threshold",
      operator: "below",
      threshold: 1,
      windowMinutes: 5,
      consecutive: 2,
    });
    f.due(rule.id);
    f.series.push(0, 12);
    await f.engine.schedule();
    f.service.saveRule(
      f.actor,
      f.team.id,
      { version: rule.version, name: "Changed rule" },
      rule.id,
    );
    f.advance(300000);
    f.due(rule.id);
    f.series.push(0, 0);
    await f.engine.schedule();
    expect(f.state(rule.id)).toMatchObject({
      consecutive: 0,
      last_state: "evaluation_deferred",
    });
    expect(
      f.db.sqlite.query("SELECT * FROM notification_deliveries").all(),
    ).toHaveLength(0);
  } finally {
    f.db.close();
  }
});

test("preview-send replay survives preview cleanup and still checks current site permissions", async () => {
  const f = fixture();
  try {
    const rule = f.rule();
    const preview = await f.engine.preview(f.actor, f.team.id, rule.id);
    const input = { previewId: preview.id, idempotencyKey: "send-once" };
    const sent = f.engine.sendPreview(f.actor, f.team.id, input);
    f.advance(3600001);
    await f.engine.dispatch({ enqueue: async () => {} });
    expect(
      f.db.sqlite.query("SELECT * FROM notification_previews").all(),
    ).toHaveLength(0);
    expect(f.restart().sendPreview(f.actor, f.team.id, input)).toEqual(sent);
    expect(
      f.db.sqlite.query("SELECT * FROM notification_runs").all(),
    ).toHaveLength(1);
    expect(
      f.db.sqlite.query("SELECT * FROM notification_deliveries").all(),
    ).toHaveLength(1);
    expect(() =>
      f.engine.sendPreview(f.actor, f.team.id, {
        ...input,
        previewId: "different",
      }),
    ).toThrow("different parameters");
    expect(() =>
      f.engine.sendPreview(f.actor, f.team.id, {
        ...input,
        idempotencyKey: "new-send",
      }),
    ).toThrow("Preview not found");
    const other = f.db.createTeam("owner", "Other team");
    f.db.sqlite
      .query("UPDATE sites SET team_id=? WHERE id=?")
      .run(other.id, f.site.id);
    expect(() => f.engine.sendPreview(f.actor, f.team.id, input)).toThrow();
    expect(f.sends).toBe(0);
  } finally {
    f.db.close();
  }
});

test("multi-site outage evidence survives unavailable metrics and another site recovering", async () => {
  const f = fixture();
  try {
    const second = f.db.createSite("owner", f.team.id, "second.test", "UTC");
    f.service.updateChannel(f.actor, f.team.id, f.channel.id, {
      version: f.channel.version,
      siteIds: [f.site.id, second.id],
    });
    const rule = f.rule({
      kind: "threshold",
      operator: "below",
      threshold: 1,
      windowMinutes: 5,
      consecutive: 2,
      siteIds: [f.site.id, second.id],
      recovery: true,
    });
    f.due(rule.id);
    f.series.push(0, 12, 0, 12);
    await f.engine.schedule();
    f.advance(300000);
    f.series.push(null, 0);
    await f.engine.schedule();
    expect(f.state(rule.id)).toMatchObject({
      consecutive: 1,
      last_state: "evaluation_deferred",
    });
    f.advance(300000);
    f.series.push(0, 0, 12, 0);
    await f.restart().schedule();
    expect(f.state(rule.id)).toMatchObject({
      alerting: 1,
      consecutive: 2,
      last_state: "queued",
    });
    expect(
      f.db.sqlite.query("SELECT * FROM notification_deliveries").all(),
    ).toHaveLength(1);
  } finally {
    f.db.close();
  }
});

test("MCP preview replay honors destination scope changes and revoked authorization", async () => {
  const f = fixture();
  try {
    f.grant();
    const scopes = [
      "analytics:read",
      "notifications:read",
      "notifications:send",
    ];
    f.db.sqlite
      .query("INSERT INTO mcp_grants VALUES (?,?,?,?,NULL)")
      .run("owner", "client", JSON.stringify([f.site.id]), f.now);
    f.db.sqlite
      .query("UPDATE team_mcp_grants SET scopes=? WHERE id='grant'")
      .run(JSON.stringify(scopes));
    const actor = { userId: "owner", clientId: "client", scopes };
    const rule = f.rule();
    const preview = await f.engine.preview(actor, f.team.id, rule.id);
    const input = { previewId: preview.id, idempotencyKey: "mcp-send-once" };
    const sent = f.engine.sendPreview(actor, f.team.id, input);
    f.advance(3600001);
    await f.engine.dispatch({ enqueue: async () => {} });
    expect(f.engine.sendPreview(actor, f.team.id, input)).toEqual(sent);
    f.db.sqlite
      .query("UPDATE team_mcp_grants SET channel_ids='[]' WHERE id='grant'")
      .run();
    expect(() => f.engine.sendPreview(actor, f.team.id, input)).toThrow(
      "outside this connection",
    );
    f.db.sqlite
      .query("UPDATE team_mcp_grants SET revoked_at=? WHERE id='grant'")
      .run(Date.now());
    expect(() => f.engine.sendPreview(actor, f.team.id, input)).toThrow(
      "missing or expired",
    );
    expect(
      f.db.sqlite.query("SELECT * FROM notification_deliveries").all(),
    ).toHaveLength(1);
    expect(f.sends).toBe(0);
  } finally {
    f.db.close();
  }
});

test("deleting grant tombstones draft and paused rules and failed runs", async () => {
  const f = fixture();
  try {
    f.grant();
    const draft = f.rule(),
      paused = f.rule();
    f.db.sqlite
      .query(
        "UPDATE notification_rules SET grant_id='grant',status=? WHERE id=?",
      )
      .run("draft", draft.id);
    f.db.sqlite
      .query(
        "UPDATE notification_rules SET grant_id='grant',status=? WHERE id=?",
      )
      .run("paused", paused.id);
    const run = f.engine.test(f.actor, f.team.id, {
      channelId: f.channel.id,
      idempotencyKey: "test",
    });
    f.db.sqlite
      .query("UPDATE notification_runs SET grant_id='grant' WHERE id=?")
      .run(run.runId);
    f.db.sqlite
      .query(
        "UPDATE notification_deliveries SET status='failed' WHERE run_id=?",
      )
      .run(run.runId);
    f.db.sqlite.query("DELETE FROM oauthClient WHERE clientId='client'").run();
    for (const r of [draft, paused]) {
      expect(
        f.service.getRule(f.actor, f.team.id, r.id).authorizationRevoked,
      ).toBe(true);
      expect(f.state(r.id)).toMatchObject({
        status: "paused",
        grant_id: null,
        last_state: "authorization_revoked",
      });
      await expect(f.engine.preview(f.actor, f.team.id, r.id)).rejects.toThrow(
        "ownership takeover",
      );
    }
    expect(() =>
      f.service.saveRule(
        f.actor,
        f.team.id,
        { status: "active", version: f.state(draft.id).version },
        draft.id,
      ),
    ).toThrow();
    f.service.saveRule(
      f.actor,
      f.team.id,
      {
        status: "draft",
        version: f.state(draft.id).version,
        takeOwnership: true,
      },
      draft.id,
    );
    expect(
      f.service.getRule(f.actor, f.team.id, draft.id).authorizationRevoked,
    ).toBe(false);
    await expect(
      f.engine.preview(f.actor, f.team.id, draft.id),
    ).resolves.toBeTruthy();
    const id = run.deliveryIds[0]!;
    f.engine.retry(f.actor, f.team.id, id, { idempotencyKey: "retry" });
    await f.engine.deliver(id);
    expect(f.sends).toBe(0);
    expect(f.service.delivery(f.actor, f.team.id, id).errorCode).toBe(
      "authorization_revoked",
    );
  } finally {
    f.db.close();
  }
});

for (const original of [true, false])
  test(`additive upgrade preserves data and safely deletes grant (${original ? "original PR" : "2e0601e"} schema)`, () => {
    const directory = mkdtempSync(join(tmpdir(), "notification-upgrade-"));
    const path = join(directory, "control.sqlite");
    let db: ControlDatabase | undefined;
    try {
      db = new ControlDatabase(path);
      db.close();
      db = undefined;
      const raw = new Database(path);
      raw.exec("PRAGMA foreign_keys=OFF");
      for (const { name } of raw
        .query<
          { name: string },
          []
        >("SELECT name FROM sqlite_master WHERE type='table' AND (name LIKE 'notification_%' OR name='team_mcp_grants')")
        .all())
        raw.exec(`DROP TABLE ${name}`);
      // Replay only the ownership and email migrations on top of the earlier notification schema.
      raw
        .query("DELETE FROM schema_migrations WHERE version IN (?, ?)")
        .run(notificationOwnershipVersion, notificationOwnershipVersion + 1);
      raw.exec(
        "ALTER TABLE email_delivery_settings DROP COLUMN team_email_channels; ALTER TABLE email_delivery_settings DROP COLUMN team_daily_notification_emails",
      );
      const prior = original
        ? notificationMigration
            .replaceAll(" ON DELETE SET NULL", "")
            .replace(
              "REFERENCES notification_rules(id) ON DELETE CASCADE",
              "REFERENCES notification_rules(id)",
            )
            .replace(/CREATE INDEX notification_runs_(created|rule)[^;]*;/g, "")
            .replace(
              /CREATE TRIGGER notification_grant_deleted[\s\S]*?END;/,
              "",
            )
        : notificationMigration;
      raw.exec(prior);
      raw.exec(
        "INSERT INTO user(id,name,email,email_verified,image,created_at,updated_at) VALUES ('owner','Owner','owner@test.invalid',1,NULL,0,0); INSERT INTO teams(id,name,created_at,slug) VALUES ('team','Team',0,'team'); INSERT INTO oauthClient(id,clientId,redirectUris) VALUES ('client','client','[]'); INSERT INTO team_mcp_grants(id,team_id,user_id,client_id,site_ids,channel_ids,scopes,authorized_at,expires_at) VALUES ('grant','team','owner','client','[]','\"*\"','[]',0,9999999999999); INSERT INTO notification_rules(id,team_id,name,config,status,user_id,grant_id,created_at,updated_at) VALUES ('rule','team','Report','{}','draft','owner','grant',0,0); INSERT INTO notification_runs VALUES ('run','team','rule',1,'occurrence','[]','owner','grant','evaluated',NULL,NULL,0,0); INSERT INTO notification_credentials VALUES ('cred','team','bark','sealed',1,'owner',0,0); INSERT INTO notification_channels VALUES ('chan','team','Phone','bark','cred','{}','[]','active',1,0,0)",
      );
      raw.close();
      db = new ControlDatabase(path);
      expect(
        db.sqlite.query("SELECT * FROM notification_runs").all(),
      ).toHaveLength(1);
      expect(
        db.sqlite.query("SELECT credential_id FROM notification_channels").get(),
      ).toEqual({ credential_id: "cred" });
      expect(db.sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
      db.sqlite.query("DELETE FROM oauthClient WHERE clientId='client'").run();
      expect(
        db.sqlite
          .query(
            "SELECT resource_id FROM notification_revoked_ownership ORDER BY resource_id",
          )
          .all(),
      ).toEqual([{ resource_id: "rule" }, { resource_id: "run" }]);
      expect(db.sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
      expect(
        db.sqlite
          .query(
            "SELECT name FROM sqlite_master WHERE type='index' AND name='notification_runs_created'",
          )
          .get(),
      ).toBeTruthy();
    } finally {
      db?.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

test("channel tests stop after one failed attempt; an explicit retry sends once and keeps its audit count", async () => {
  const f = fixture();
  try {
    f.outcomes.push(new NotificationTransportError("network_error"));
    const run = f.engine.test(f.actor, f.team.id, {
      channelId: f.channel.id,
      idempotencyKey: "test-once",
    });
    const id = run.deliveryIds[0]!;
    await f.engine.deliver(id);
    expect(f.service.delivery(f.actor, f.team.id, id)).toMatchObject({
      status: "failed",
      attempts: 1,
    });
    f.advance(60000);
    await f.restart().deliver(id);
    expect(f.sends).toBe(1);
    f.engine.retry(f.actor, f.team.id, id, {
      idempotencyKey: "explicit-retry",
    });
    await f.engine.deliver(id);
    expect(f.service.delivery(f.actor, f.team.id, id)).toMatchObject({
      status: "accepted",
      attempts: 2,
    });
    expect(f.sends).toBe(2);
  } finally {
    f.db.close();
  }
});

test("scheduled reports still retry transient failures, but uncertain receipts stop until confirmed", async () => {
  const f = fixture();
  try {
    const rule = f.rule();
    f.due(rule.id);
    await f.engine.schedule();
    const id = f.db.sqlite
      .query<any, []>("SELECT id FROM notification_deliveries")
      .get().id;
    f.outcomes.push(new NotificationTransportError("network_error"));
    await f.engine.deliver(id);
    expect(f.service.delivery(f.actor, f.team.id, id)).toMatchObject({
      status: "retrying",
      attempts: 1,
    });
    f.advance(60000);
    f.outcomes.push(new NotificationTransportError("delivery_timeout", true));
    await f.restart().deliver(id);
    expect(f.service.delivery(f.actor, f.team.id, id)).toMatchObject({
      status: "ambiguous",
      attempts: 2,
    });
    f.advance(60000);
    await f.restart().deliver(id);
    expect(f.sends).toBe(2);
    expect(() =>
      f.engine.retry(f.actor, f.team.id, id, { idempotencyKey: "unsafe" }),
    ).toThrow("uncertain");
    f.engine.retry(f.actor, f.team.id, id, {
      idempotencyKey: "confirmed",
      acceptDuplicateRisk: true,
    });
    await f.engine.deliver(id);
    expect(f.service.delivery(f.actor, f.team.id, id)).toMatchObject({
      status: "accepted",
      attempts: 3,
    });
  } finally {
    f.db.close();
  }
});
