import { test, expect } from "bun:test";
import { ControlDatabase } from "@evumi/db";
import { notificationScopes, type ProviderParameters } from "@evumi/shared";
import { NotificationService } from "./notifications";
import { sendNotification } from "./notification-providers";
import {
  saveConsentTeamGrants,
  revokeConnectionNotificationGrants,
} from "./notification-access";
import { seal } from "./sealed-credentials";

const key = Buffer.alloc(32, 7);
function fixture() {
  const db = new ControlDatabase(":memory:");
  for (const id of ["owner", "other"])
    db.sqlite
      .query("INSERT INTO user(id,name,email,email_verified,image,created_at,updated_at) VALUES (?,?,?,1,NULL,0,0)")
      .run(id, id, `${id}@test.invalid`);
  const team = db.createTeam("owner", "Team");
  const site = db.createSite("owner", team.id, "example.test", "UTC");
  db.sqlite
    .query(
      "INSERT INTO oauthClient(id,clientId,name,redirectUris) VALUES (?,?,?,?)",
    )
    .run("client", "client", "Agent", "[]");
  db.sqlite
    .query("INSERT INTO mcp_grants VALUES (?,?,?,?,NULL)")
    .run("owner", "client", JSON.stringify([site.id]), Date.now());
  const scopes = ["analytics:read", ...notificationScopes];
  saveConsentTeamGrants(
    db,
    "owner",
    "client",
    scopes,
    [site.id],
    [{ teamId: team.id, channelIds: "*" }],
  );
  const actor = { userId: "owner", clientId: "client", scopes };
  const web = { userId: "owner" };
  const service = new NotificationService(db, () => key.toString("base64"));
  const channel = service.createChannel(web, team.id, {
    name: "Original channel",
    provider: "bark",
    parameters: {
      deviceKey: "hidden-device-key",
      serverUrl: "https://api.day.app",
    },
    siteIds: [site.id],
    idempotencyKey: "channel",
    status: "active",
  });
  const rule = service.saveRule(actor, team.id, {
    name: "Daily traffic",
    config: { kind: "daily", siteIds: [site.id], channelIds: [channel.id] },
    status: "active",
    idempotencyKey: "rule",
  });
  return { db, team, site, actor, web, service, channel, rule };
}

for (const action of ["downgrade", "revoke", "drop-team"] as const)
  test(`${action} stops old notification work`, () => {
    const f = fixture();
    try {
      f.db.sqlite
        .query(
          "INSERT INTO notification_runs VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
        )
        .run(
          "run",
          f.team.id,
          f.rule.id,
          1,
          "occurrence",
          JSON.stringify([f.site.id]),
          "owner",
          f.rule.grantId,
          "manual",
          null,
          "{}",
          Date.now(),
          Date.now() + 100000,
        );
      f.db.sqlite
        .query(
          "INSERT INTO notification_deliveries(id,team_id,run_id,channel_id,channel_version,credential_version,status,next_attempt_at,created_at,updated_at) VALUES (?,?,?,?,1,1,'queued',0,0,0)",
        )
        .run("delivery", f.team.id, "run", f.channel.id);
      if (action === "revoke")
        revokeConnectionNotificationGrants(f.db, "owner", "client");
      else if (action === "downgrade")
        saveConsentTeamGrants(
          f.db,
          "owner",
          "client",
          ["analytics:read"],
          [f.site.id],
          undefined,
        );
      else {
        const team2 = f.db.createTeam("owner", "Other team"),
          site2 = f.db.createSite("owner", team2.id, "other.test", "UTC");
        saveConsentTeamGrants(
          f.db,
          "owner",
          "client",
          f.actor.scopes,
          [site2.id],
          [{ teamId: team2.id, channelIds: "*" }],
        );
      }
      expect(f.service.rule(f.team.id, f.rule.id).status).toBe("paused");
      expect(
        f.db.sqlite
          .query<any, []>("SELECT status FROM notification_deliveries")
          .get()!.status,
      ).toBe("skipped");
      expect(() =>
        f.service.authorize(f.actor, f.team.id, ["notifications:send"]),
      ).toThrow();
    } finally {
      f.db.sqlite.close();
    }
  });

test("unlinked credential rotation checks creator ownership", () => {
  const f = fixture();
  try {
    const credential = f.service.createCredential(f.web, f.team.id, {
      provider: "telegram",
      parameters: { token: "123:secret" },
      idempotencyKey: "credential",
    });
    f.db.sqlite
      .query(
        "UPDATE notification_credentials SET created_by='other' WHERE id=?",
      )
      .run(credential.id);
    expect(() =>
      f.service.rotateCredential(f.actor, f.team.id, credential.id, {
        version: 1,
        parameters: { token: "123:replacement" },
      }),
    ).toThrow("outside this connection");
  } finally {
    f.db.sqlite.close();
  }
});

test("Bark endpoint and device key are bound and endpoint changes require a fresh key", () => {
  const f = fixture();
  try {
    expect(f.channel.parameters.serverUrl).toBeUndefined();
    expect(JSON.stringify(f.channel)).not.toContain("hidden-device-key");
    expect(() =>
      f.service.updateChannel(f.actor, f.team.id, f.channel.id, {
        version: 1,
        parameters: { serverUrl: "https://attacker.example" },
      }),
    ).toThrow();
    expect(() =>
      f.service.rotateCredential(f.actor, f.team.id, f.channel.credentialId, {
        version: 1,
        parameters: { serverUrl: "https://attacker.example" },
      }),
    ).toThrow("re-entering");
    expect(() =>
      f.service.createChannel(f.actor, f.team.id, {
        name: "Reuse",
        provider: "bark",
        credentialId: f.channel.credentialId,
        parameters: { serverUrl: "https://attacker.example" },
        siteIds: [f.site.id],
        idempotencyKey: "reuse",
      }),
    ).toThrow();
    f.service.rotateCredential(f.actor, f.team.id, f.channel.credentialId, {
      version: 1,
      parameters: { serverUrl: "https://new.example", deviceKey: "new-key" },
    });
    expect(
      f.service.credentialParameters(
        f.service.credential(f.team.id, f.channel.credentialId),
      ),
    ).toEqual({ serverUrl: "https://new.example", deviceKey: "new-key" });
  } finally {
    f.db.sqlite.close();
  }
});

test("legacy unbound Bark credentials fail closed", () => {
  const f = fixture();
  try {
    const id = f.channel.credentialId;
    f.db.sqlite
      .query("UPDATE notification_credentials SET ciphertext=? WHERE id=?")
      .run(
        seal(
          { deviceKey: "legacy-secret" },
          key,
          `notifications:${f.team.id}:${id}:bark`,
        ),
        id,
      );
    expect(() =>
      f.service.credentialParameters(f.service.credential(f.team.id, id)),
    ).toThrow("Re-enter");
    expect(() =>
      f.service.rotateCredential(f.actor, f.team.id, id, {
        version: 1,
        parameters: { serverUrl: "https://attacker.example" },
      }),
    ).toThrow();
    f.service.rotateCredential(f.actor, f.team.id, id, {
      version: 1,
      parameters: { serverUrl: "https://api.day.app", deviceKey: "new-key" },
    });
    expect(
      f.service.credentialParameters(f.service.credential(f.team.id, id))
        .deviceKey,
    ).toBe("new-key");
  } finally {
    f.db.sqlite.close();
  }
});

test("pausing and archiving rules works after channel archival", () => {
  const f = fixture();
  try {
    f.service.updateChannel(f.web, f.team.id, f.channel.id, {
      version: 1,
      status: "archived",
    });
    const paused = f.service.saveRule(
      f.web,
      f.team.id,
      { version: 1, status: "paused" },
      f.rule.id,
    );
    expect(paused.status).toBe("paused");
    expect(
      f.service.saveRule(
        f.web,
        f.team.id,
        { version: paused.version, status: "archived" },
        f.rule.id,
      ).status,
    ).toBe("archived");
  } finally {
    f.db.sqlite.close();
  }
});

test("delivery search matches channel and rule names and IDs", () => {
  const f = fixture();
  try {
    f.db.sqlite
      .query("INSERT INTO notification_runs VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)")
      .run(
        "run",
        f.team.id,
        f.rule.id,
        1,
        "occurrence",
        JSON.stringify([f.site.id]),
        "owner",
        f.rule.grantId,
        "manual",
        null,
        "{}",
        Date.now(),
        Date.now() + 100000,
      );
    f.db.sqlite
      .query(
        "INSERT INTO notification_deliveries(id,team_id,run_id,channel_id,channel_version,credential_version,status,next_attempt_at,created_at,updated_at) VALUES (?,?,?,?,1,1,'queued',0,0,0)",
      )
      .run("delivery-unique", f.team.id, "run", f.channel.id);
    for (const search of [
      "Original channel",
      "Daily traffic",
      "delivery-unique",
    ])
      expect(
        f.service.list(f.web, f.team.id, "deliveries", { search }).total,
      ).toBe(1);
  } finally {
    f.db.sqlite.close();
  }
});

test("Telegram official defaults remain compatible while endpoint changes require the token", async () => {
  const f = fixture();
  try {
    const c = f.service.createChannel(f.web, f.team.id, {
      name: "Telegram",
      provider: "telegram",
      parameters: { token: "123:old_secret", chatId: "-12345" },
      siteIds: [f.site.id],
      idempotencyKey: "telegram-default",
    });
    const credential = () => f.service.credential(f.team.id, c.credentialId);
    expect(f.service.credentialParameters(credential()).serverUrl).toBe(
      "https://api.telegram.org",
    );
    // Simulate a pre-upgrade credential; it was only ever sent to the official host.
    f.db.sqlite
      .query("UPDATE notification_credentials SET ciphertext=? WHERE id=?")
      .run(
        seal(
          { token: "123:old_secret" },
          key,
          `notifications:${f.team.id}:${c.credentialId}:telegram`,
        ),
        c.credentialId,
      );
    expect(f.service.credentialParameters(credential()).serverUrl).toBe(
      "https://api.telegram.org",
    );
    expect(() =>
      f.service.rotateCredential(f.web, f.team.id, c.credentialId, {
        version: 1,
        parameters: { serverUrl: "https://notify.example" },
      }),
    ).toThrow("re-entering");
    expect(() =>
      f.service.updateChannel(f.web, f.team.id, c.id, {
        version: 1,
        parameters: { serverUrl: "https://notify.example" },
      }),
    ).toThrow();
    f.service.rotateCredential(f.web, f.team.id, c.credentialId, {
      version: 1,
      parameters: {
        serverUrl: "https://notify.example",
        token: "123:new_secret",
      },
    });
    expect(f.service.credentialParameters(credential())).toEqual({
      serverUrl: "https://notify.example",
      token: "123:new_secret",
    });
    expect(
      f.service.getChannel(f.web, f.team.id, c.id).parameters.serverUrl,
    ).toBeUndefined();
    const endpoints: string[] = [];
    for (const parameters of [
      { token: "123:fixture", chatId: "-12345" },
      {
        token: "123:fixture",
        chatId: "-12345",
        serverUrl: "https://notify.example/",
      },
    ] as ProviderParameters[]) {
      await sendNotification(
        "telegram",
        parameters,
        {
          schemaVersion: 1,
          title: "Test",
          text: "Fixture",
          reportUrl: "https://example.test",
          observedAt: 0,
          data: {},
        },
        "fixture",
        async (url) => {
          endpoints.push(url);
          return { status: 200, body: '{"ok":true}' };
        },
      );
    }
    expect(endpoints).toEqual([
      "https://api.telegram.org/bot123:fixture/sendMessage",
      "https://notify.example/bot123:fixture/sendMessage",
    ]);
  } finally {
    f.db.close();
  }
});

test("Bark key lookup failures give actionable errors without exposing the echoed key", async () => {
  const key = "private-fixture-push-key";
  const message = {
    schemaVersion: 1 as const,
    title: "Test",
    text: "Fixture",
    reportUrl: "https://example.test",
    observedAt: 0,
    data: {},
  };
  const outcome = await sendNotification(
    "bark",
    { deviceKey: key },
    message,
    "fixture",
    async (url, body) => {
      expect(url).toBe("https://api.day.app/push");
      expect(JSON.parse(body)).toMatchObject({ device_key: key });
      expect(JSON.parse(body)).not.toHaveProperty("device_token");
      return {
        status: 400,
        body: JSON.stringify({
          code: 400,
          message: `failed to get device token: failed to get [${key}] device token from database`,
        }),
      };
    },
  );
  expect(outcome).toEqual({ status: "failed", code: "bark_device_key_unknown" });
  expect(JSON.stringify(outcome)).not.toContain(key);
  // Self-hosted servers may use arbitrary key formats; do not reject hex keys.
  expect(
    await sendNotification(
      "bark",
      { deviceKey: "a".repeat(64) },
      message,
      "fixture",
      async () => ({ status: 200, body: '{"code":200}' }),
    ),
  ).toMatchObject({ status: "accepted" });
  expect(
    await sendNotification(
      "bark",
      { deviceKey: key },
      message,
      "fixture",
      async () => ({ status: 400, body: '{"code":400,"message":"unrelated error"}' }),
    ),
  ).toEqual({ status: "failed", code: "provider_rejected" });
});
