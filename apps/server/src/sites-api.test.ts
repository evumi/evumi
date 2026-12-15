import { test, expect } from "bun:test";
import { Elysia } from "elysia";
import {
  ControlDatabase,
  createApiKey,
  authenticateApiKey,
  propertyKeys,
  savePreferences,
  siteGoals,
  sitePreferences,
} from "@evumi/db";
import { HttpError } from "@evumi/shared";
import { sitesApiModule } from "./module/sites-api";
import { shareLinksMigration } from "../../../packages/db/src/share-links";
const sitesApi = (...args: Parameters<typeof sitesApiModule>) =>
  new Elysia({ prefix: "/api" }).use(sitesApiModule(...args));

function fixture() {
  const db = new ControlDatabase(":memory:");
  shareLinksMigration(db.sqlite);
  for (const id of ["owner", "admin", "editor", "guest"])
    db.sqlite
      .query("INSERT INTO user(id,name,email,email_verified,image,created_at,updated_at) VALUES (?,?,?,0,NULL,0,0)")
      .run(id, id, id + "@example.invalid");
  const team = db.createTeam("owner", "API fixtures"),
    other = db.createTeam("owner", "Other team");
  for (const role of ["admin", "editor", "guest"])
    db.sqlite
      .query("INSERT INTO memberships(team_id,user_id,role) VALUES (?,?,?)")
      .run(team.id, role, role);
  const sites = Array.from({ length: 5 }, (_, i) =>
    db.createSite("owner", team.id, `site-${i}.test`, "UTC"),
  );
  const outside = db.createSite("owner", other.id, "outside.test", "UTC");
  const management = createApiKey(db, "owner", team.id, {
      name: "management",
      kind: "sites",
    }),
    stats = createApiKey(db, "owner", team.id, { name: "stats" }),
    limited = createApiKey(db, "owner", team.id, {
      name: "one",
      kind: "sites",
      siteIds: [sites[0]!.id],
    });
  const app = new Elysia()
    .onError(({ error, set }) => {
      const resolved = error instanceof HttpError ? error : error instanceof Error && error.cause instanceof HttpError ? error.cause : error;
      set.status = resolved instanceof HttpError ? resolved.status : 500;
      return {
        error: resolved instanceof Error ? resolved.message : "Request failed",
      };
    })
    .use(
      sitesApi(
        db,
        "deterministic-sites-api-cursor-fixture-secret",
        async () => ["observed"],
      ),
    );
  const request = async (
    path: string,
    method = "GET",
    body?: unknown,
    token: string | null = management.token,
  ) => {
    const r = await app.handle(
      new Request("http://localhost/api/v1/sites" + path, {
        method,
        headers: {
          ...(token ? { authorization: "Bearer " + token } : {}),
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      }),
    );
    return { status: r.status, headers: r.headers, data: await r.json() };
  };
  return {
    db,
    team,
    other,
    sites,
    outside,
    management,
    stats,
    limited,
    app,
    request,
  };
}
test("Sites API enforces team/key boundaries, read-only defaults and administrator lifecycle", async () => {
  const f = fixture();
  try {
    expect((await f.request("", "GET", undefined, null)).status).toBe(401);
    const read = await f.request("", "GET", undefined, f.stats.token);
    expect(read.status).toBe(200);
    expect(read.data.sites).toHaveLength(5);
    expect(read.headers.get("cache-control")).toBe("no-store");
    expect(read.headers.get("x-ratelimit-limit")).toBe("600");
    for (const [path, method, body] of [
      ["", "POST", { domain: "new.test" }],
      [
        "/goals",
        "PUT",
        { site_id: "site-0.test", goal_type: "event", event_name: "Signup" },
      ],
      ["/site-0.test", "PUT", { domain: "rename.test" }],
      ["/custom-props", "PUT", { site_id: "site-0.test", property: "plan" }],
      ["/site-0.test", "DELETE", {}],
    ] as const)
      expect((await f.request(path, method, body, f.stats.token)).status).toBe(
        403,
      );
    expect((await f.request("/outside.test")).status).toBe(404);
    expect((await f.request("?team_id=" + f.other.id)).status).toBe(404);
    expect((await f.request("/teams")).data.teams).toEqual([
      { id: f.team.id, name: "API fixtures", api_available: true },
    ]);
    expect(
      (await f.request("", "GET", undefined, f.limited.token)).data.sites,
    ).toEqual([{ domain: "site-0.test", timezone: "UTC" }]);
    expect(
      (await f.request("/site-1.test", "GET", undefined, f.limited.token))
        .status,
    ).toBe(404);
    expect(
      (await f.request("", "POST", { domain: "new.test" }, f.limited.token))
        .status,
    ).toBe(403);
    expect(() =>
      createApiKey(f.db, "editor", f.team.id, { name: "bad", kind: "sites" }),
    ).toThrow();
    const admin = createApiKey(f.db, "admin", f.team.id, {
      name: "admin",
      kind: "sites",
    });
    expect(authenticateApiKey(f.db, "Bearer " + admin.token).kind).toBe(
      "sites",
    );
    f.db.updateRole("owner", f.team.id, "admin", "editor");
    expect((await f.request("", "GET", undefined, admin.token)).status).toBe(
      401,
    );
  } finally {
    f.db.close();
  }
});
test("Site creation and rename validate before writing, persists rename aliases and refuses unimplemented configuration", async () => {
  const f = fixture();
  try {
    const before = (await f.request("")).data.sites.length;
    for (const input of [
      { domain: "new.test", timezone: "invalid/timezone" },
      {
        domain: "new.test",
        tracker_script_configuration: { outbound_links: true },
      },
      { domain: "new.test", team_id: f.other.id },
      { domain: "site-0.test" },
      { domain: "bad/path" },
    ])
      expect(
        (await f.request("", "POST", input)).status,
      ).toBeGreaterThanOrEqual(400);
    expect((await f.request("")).data.sites).toHaveLength(before);
    expect((await f.request("", "POST", { domain: "new.test" })).data).toEqual({
      domain: "new.test",
      timezone: "Etc/UTC",
    });
    expect(
      (
        await f.request("/new.test", "PUT", {
          domain: "newer.test",
          timezone: "Asia/Shanghai",
        })
      ).data,
    ).toEqual({ domain: "newer.test", timezone: "Asia/Shanghai" });
    expect((await f.request("/new.test")).data).toEqual({
      domain: "newer.test",
      timezone: "Asia/Shanghai",
      custom_properties: ["observed"],
    });
    expect(
      f.db.sites("owner", f.team.id).some((s) => s.domain === "newer.test"),
    ).toBe(true);
    expect(
      (await f.request("/newer.test", "PUT", { domain: "outside.test" }))
        .status,
    ).toBe(409);
    expect((await f.request("/newer.test", "DELETE", {})).data).toEqual({
      deleted: true,
    });
    expect(f.db.resolveDomain("newer.test")).toBeNull();
    expect((await f.request("/newer.test", "DELETE", {})).status).toBe(404);
  } finally {
    f.db.close();
  }
});
test("cursor pagination is stable in both directions and bound to key, resource and page size", async () => {
  const f = fixture();
  try {
    const first = (await f.request("?limit=2")).data;
    expect(first.sites).toHaveLength(2);
    expect(first.meta.before).toBeNull();
    expect(first.meta.after).toBeString();
    const second = (await f.request("?limit=2&after=" + first.meta.after)).data;
    expect(second.sites).toHaveLength(2);
    expect(
      (await f.request("?limit=2&before=" + second.meta.before)).data.sites,
    ).toEqual(first.sites);
    const third = (await f.request("?limit=2&after=" + second.meta.after)).data;
    expect(third.sites).toHaveLength(1);
    expect(third.meta.after).toBeNull();
    expect(
      new Set(
        [...first.sites, ...second.sites, ...third.sites].map((s) => s.domain),
      ).size,
    ).toBe(5);
    for (const suffix of [
      "?limit=3&after=" + first.meta.after,
      "?limit=2&before=x&after=x",
      "?limit=2&after=" + first.meta.after + "x",
      "?limit=101",
      "?limit=0",
      "?limit=1&limit=2",
    ])
      expect((await f.request(suffix)).status).toBe(400);
    expect(
      (
        await f.request(
          "?limit=2&after=" + first.meta.after,
          "GET",
          undefined,
          f.stats.token,
        )
      ).status,
    ).toBe(400);
    expect(
      (await f.request("/teams?limit=2&after=" + first.meta.after)).status,
    ).toBe(400);
    // Inserting a later page does not shift an existing cursor back to repeated rows.
    f.db.createSite("owner", f.team.id, "added.test", "UTC");
    const next = (await f.request("?limit=2&after=" + first.meta.after)).data;
    expect(
      next.sites.every(
        (s: { domain: string }) =>
          !first.sites.some((p: { domain: string }) => p.domain === s.domain),
      ),
    ).toBe(true);
  } finally {
    f.db.close();
  }
});
test("goals share web rules, preserve idempotency and isolate deletion by site and owner", async () => {
  const f = fixture();
  try {
    const body = {
      site_id: "site-0.test",
      goal_type: "event",
      event_name: "Purchase",
      custom_props: { plan: "pro", currency: "USD" },
      display_name: "Paid signup",
    };
    const first = await f.request("/goals", "PUT", body);
    expect(first.status).toBe(200);
    expect(first.data).toMatchObject({
      domain: "site-0.test",
      display_name: "Paid signup",
      event_name: "Purchase",
      page_path: null,
      custom_props: body.custom_props,
    });
    const again = await f.request("/goals", "PUT", {
      ...body,
      display_name: "Ignored update",
      custom_props: { currency: "USD", plan: "pro" },
    });
    expect(again.data).toEqual(first.data);
    expect(siteGoals(f.db, f.sites[0]!.id)).toHaveLength(1);
    const second = await f.request("/goals", "PUT", {
      ...body,
      custom_props: { plan: "free" },
    });
    expect(second.data.id).not.toBe(first.data.id);
    const page = await f.request("/goals", "PUT", {
      site_id: "site-0.test",
      goal_type: "page",
      page_path: "/docs/*",
    });
    expect(page.data.display_name).toBe("Visit /docs/*");
    const list = await f.request("/goals?site_id=site-0.test&limit=2");
    expect(list.data.goals).toHaveLength(2);
    expect(list.data.meta.after).toBeString();
    expect(list.data.goals[0]).not.toHaveProperty("domain");
    expect(
      (
        await f.request("/goals", "PUT", {
          ...body,
          custom_props: { plan: null },
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await f.request("/goals", "PUT", {
          site_id: "site-0.test",
          goal_type: "unknown",
          event_name: "x",
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await f.request("/goals/" + first.data.id, "DELETE", {
          site_id: "site-1.test",
        })
      ).status,
    ).toBe(404);
    const admin = createApiKey(f.db, "admin", f.team.id, {
      kind: "sites",
      name: "admin",
    });
    expect(
      (
        await f.request(
          "/goals/" + first.data.id,
          "DELETE",
          { site_id: "site-0.test" },
          admin.token,
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await f.request("/goals/" + first.data.id, "DELETE", {
          site_id: "site-0.test",
        })
      ).data,
    ).toEqual({ deleted: true });
    expect(
      (
        await f.request("/goals/" + first.data.id, "DELETE", {
          site_id: "site-0.test",
        })
      ).status,
    ).toBe(404);
  } finally {
    f.db.close();
  }
});
test("properties support slashes, are idempotent and reflect both API and web settings", async () => {
  const f = fixture();
  try {
    const input = { site_id: "site-0.test", property: "plan/tier" };
    for (let i = 0; i < 2; i++)
      expect((await f.request("/custom-props", "PUT", input)).data).toEqual({
        created: true,
      });
    expect(
      (await f.request("/custom-props?site_id=site-0.test")).data
        .custom_properties,
    ).toEqual([{ property: "observed" }, { property: "plan/tier" }]);
    expect(propertyKeys(f.db, f.sites[0]!.id, [])).toEqual(["plan/tier"]);
    expect(
      (
        await f.request("/custom-props/plan/tier", "DELETE", {
          site_id: "site-0.test",
        })
      ).data,
    ).toEqual({ deleted: true });
    expect(
      (await f.request("/custom-props?site_id=site-0.test")).data
        .custom_properties,
    ).toEqual([{ property: "observed" }]);
    expect(propertyKeys(f.db, f.sites[0]!.id, [], true)).toEqual(["plan/tier"]);
    expect((await f.request("/custom-props", "PUT", input)).status).toBe(200);
    savePreferences(f.db, "owner", f.sites[0]!.id, {
      hiddenProperties: ["plan/tier", "observed"],
    });
    expect(
      (await f.request("/custom-props?site_id=site-0.test")).data
        .custom_properties,
    ).toEqual([]);
    expect(
      (
        await f.request("/custom-props", "PUT", {
          ...input,
          property: "x".repeat(301),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await f.request(
          "/custom-props/" + encodeURIComponent("with % space"),
          "DELETE",
          { site_id: "site-0.test" },
        )
      ).status,
    ).toBe(200);
    expect(sitePreferences(f.db, f.sites[0]!.id).hiddenProperties).toContain(
      "with % space",
    );
    expect(
      (await f.request("/custom-props?site_id=site-1.test")).data
        .custom_properties,
    ).toEqual([{ property: "observed" }]);
  } finally {
    f.db.close();
  }
});
test("guest list exposes site grants only, supports forms, and never pretends an invitation was sent", async () => {
  const f = fixture();
  try {
    f.db.sqlite
      .query("INSERT INTO site_grants VALUES (?,?,?)")
      .run(f.sites[0]!.id, "guest", "viewer");
    expect(
      (await f.request("/guests?site_id=site-0.test")).data.guests,
    ).toEqual([
      { email: "guest@example.invalid", role: "viewer", status: "accepted" },
    ]);
    expect(
      (await f.request("/guests?site_id=site-1.test")).data.guests,
    ).toEqual([]);
    const form = await f.app.handle(
      new Request("http://localhost/api/v1/sites/goals", {
        method: "PUT",
        headers: { authorization: "Bearer " + f.management.token },
        body: new URLSearchParams({
          site_id: "site-0.test",
          goal_type: "event",
          event_name: "Form signup",
        }),
      }),
    );
    expect(form.status).toBe(200);
    expect((await form.json()).display_name).toBe("Form signup");
    expect(
      (
        await f.request("/guests", "PUT", {
          site_id: "site-0.test",
          email: "new@example.invalid",
          role: "viewer",
        })
      ).status,
    ).toBe(501);
  } finally {
    f.db.close();
  }
});

test("Sites API PUT /shared-links creates named share links idempotently and enforces scopes", async () => {
  const f = fixture();
  try {
    // Stats (read-only) key cannot create shared links
    expect(
      (
        await f.request(
          "/shared-links",
          "PUT",
          { site_id: "site-0.test", name: "Partner" },
          f.stats.token,
        )
      ).status,
    ).toBe(403);

    // Scoped key cannot access out-of-scope site
    expect(
      (
        await f.request(
          "/shared-links",
          "PUT",
          { site_id: "site-1.test", name: "Partner" },
          f.limited.token,
        )
      ).status,
    ).toBe(404);

    // Invalid payloads rejected
    expect(
      (await f.request("/shared-links", "PUT", { site_id: "site-0.test", name: "" })).status,
    ).toBe(400);
    expect(
      (
        await f.request("/shared-links", "PUT", {
          site_id: "site-0.test",
          name: "Partner",
          password: "not-allowed-here",
        })
      ).status,
    ).toBe(400);

    // Idempotent creation
    const first = await f.request(
      "/shared-links",
      "PUT",
      { site_id: "site-0.test", name: "Partner" },
      f.limited.token,
    );
    expect(first.status).toBe(200);
    expect(first.data.name).toBe("Partner");
    expect(first.data.url).toMatch(/^http:\/\/localhost\/share\/[a-z0-9]{12}$/);

    const second = await f.request("/shared-links", "PUT", {
      site_id: "site-0.test",
      name: "Partner",
    });
    expect(second.status).toBe(200);
    expect(second.data).toEqual(first.data);

    // Different name gets a distinct slug
    const other = await f.request("/shared-links", "PUT", {
      site_id: "site-0.test",
      name: "Board",
    });
    expect(other.status).toBe(200);
    expect(other.data.name).toBe("Board");
    expect(other.data.url).not.toBe(first.data.url);

    // Form-encoded body works like other Plausible Sites API PUT endpoints
    const formRes = await f.app.handle(
      new Request("http://localhost/api/v1/sites/shared-links", {
        method: "PUT",
        headers: { authorization: "Bearer " + f.management.token },
        body: new URLSearchParams({ site_id: "site-0.test", name: "Partner" }),
      }),
    );
    expect(formRes.status).toBe(200);
    expect(await formRes.json()).toEqual(first.data);
  } finally {
    f.db.close();
  }
});

test("actual application applies error, authentication and origin guards to mounted Sites API routes", async () => {
  const { createApp } = await import("./server");
  const f = fixture();
  try {
    const cfg = {
      appUrl: "http://localhost:8787",
      port: 8787,
      sqlitePath: ":memory:",
      redisUrl: "redis://localhost:6379",
      analyticsUrl: "http://localhost:8788",
      analyticsPort: 8788,
      dataDir: "unused",
      importsDir: "unused",
      authSecret: "fixture-secret-for-sites-API-tests-123456",
      internalSecret: "fixture-internal-secret-for-tests-123456",
      trustProxy: false,
      allowSignup: false,
    };
    const app = createApp({
      config: cfg,
      db: f.db,
      queue: {} as import("@evumi/queue").IngestQueue,
    });
    const get = (path: string, init: RequestInit = {}) =>
      app.handle(new Request(cfg.appUrl + path, init));
    const unauthorized = await get("/api/v1/sites");
    expect(unauthorized.status).toBe(401);
    expect(await unauthorized.json()).toEqual({ error: "Invalid API key" });
    const headers = {
      authorization: "Bearer " + f.management.token,
      "content-type": "application/json",
    };
    expect((await get("/api/v1/sites", { headers })).status).toBe(200);
    expect(
      (
        await get("/api/v1/sites", {
          method: "POST",
          headers,
          body: "{bad JSON",
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await get("/api/v1/sites", {
          method: "POST",
          headers: { ...headers, origin: "https://foreign.test" },
          body: '{"domain":"origin.test"}',
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await get("/api/v1/sites", {
          method: "POST",
          headers,
          body: '{"domain":"mounted.test"}',
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await get("/api/v1/sites/mounted.test", {
          method: "PUT",
          headers,
          body: '{"domain":"renamed.test"}',
        })
      ).status,
    ).toBe(200);
    expect((await get("/unavailable-route")).status).toBe(404);
    // Better Auth seeds the configured OAuth resources in its async init, which only an auth
    // route awaits; finish it before the database closes.
    expect((await get("/api/auth/ok")).status).toBe(200);
  } finally {
    f.db.close();
  }
});

test("Sites API annotations: management keys add, change and delete them; Stats keys only read", async () => {
  const f = fixture();
  try {
    const at = Date.now() - 60000;
    const created = await f.request("/annotations", "POST", { site_id: "site-0.test", text: "Deploy 42", timestamp: at });
    expect(created.status).toBe(200);
    expect(created.data).toMatchObject({ text: "Deploy 42", timestamp: at, source: "api", created_by: { type: "apiKey", id: f.management.id, name: "management" } });
    // Without a timestamp the annotation marks now.
    const now = await f.request("/annotations", "POST", { site_id: "site-0.test", text: "Deploy 43" });
    expect(Math.abs(now.data.timestamp - Date.now())).toBeLessThan(5000);
    expect((await f.request("/annotations", "POST", { site_id: "site-0.test", text: "x", siteId: "y" })).status).toBe(400);
    expect((await f.request("/annotations", "POST", { site_id: "site-0.test", text: "" })).status).toBe(400);
    expect((await f.request("/annotations", "POST", { site_id: "outside.test", text: "x" })).status).toBe(404);
    expect((await f.request("/annotations", "POST", { site_id: "site-1.test", text: "x" }, f.limited.token)).status).toBe(404);
    expect((await f.request("/annotations", "POST", { site_id: "site-0.test", text: "x" }, f.stats.token)).status).toBe(403);

    const read = await f.request("/annotations?site_id=site-0.test", "GET", undefined, f.stats.token);
    expect(read.status).toBe(200);
    expect(read.data.annotations.map((a: { text: string }) => a.text)).toEqual(["Deploy 43", "Deploy 42"]);
    expect(read.data.meta).toEqual({ has_more: false });
    expect((await f.request(`/annotations?site_id=site-0.test&end=${at + 1}`)).data.annotations.map((a: { id: string }) => a.id)).toEqual([created.data.id]);
    expect((await f.request("/annotations?site_id=site-0.test&limit=1")).data.meta).toEqual({ has_more: true });
    expect((await f.request("/annotations?site_id=site-1.test", "GET", undefined, f.limited.token)).status).toBe(404);

    const path = "/annotations/" + created.data.id;
    expect((await f.request(path, "PUT", { site_id: "site-0.test", text: "Deploy 42 (hotfix)" }, f.stats.token)).status).toBe(403);
    expect((await f.request(path, "PUT", { site_id: "site-1.test", text: "Moved" })).status).toBe(404);
    expect((await f.request(path, "PUT", { site_id: "site-0.test", text: "Deploy 42 (hotfix)" })).data.text).toBe("Deploy 42 (hotfix)");
    expect((await f.request(path, "DELETE", { site_id: "site-0.test" }, f.stats.token)).status).toBe(403);
    expect((await f.request(path + "?site_id=site-0.test", "DELETE")).data).toEqual({ deleted: true });
    expect((await f.request(path, "DELETE", { site_id: "site-0.test" })).status).toBe(404);
  } finally {
    f.db.close();
  }
});

test("Sites API keys keep working when the team requires two-factor authentication and the issuer has not enrolled", async () => {
  const f = fixture();
  try {
    // The requirement is a sign-in policy: the owner who issued the keys is refused in the console.
    f.db.sqlite.query("UPDATE teams SET require_two_factor=1 WHERE id=?").run(f.team.id);
    expect(() => f.db.site("owner", f.sites[0]!.id)).toThrow("requires two-factor authentication");
    expect(() => createApiKey(f.db, "owner", f.team.id, { name: "refused" })).toThrow("requires two-factor authentication");
    expect((await f.request("")).data.sites).toHaveLength(5);
    expect((await f.request("", "POST", { domain: "machine.test" })).status).toBe(200);
    const goal = await f.request("/goals", "PUT", { site_id: "site-0.test", goal_type: "event", event_name: "Signup" });
    expect(goal.status).toBe(200);
    expect((await f.request("/goals/" + goal.data.id, "DELETE", { site_id: "site-0.test" })).status).toBe(200);
    expect((await f.request("/custom-props", "PUT", { site_id: "site-0.test", property: "plan" })).status).toBe(200);
    expect((await f.request("/custom-props/plan", "DELETE", { site_id: "site-0.test" })).status).toBe(200);
    const annotation = await f.request("/annotations", "POST", { site_id: "site-0.test", text: "Deploy" });
    expect(annotation.status).toBe(200);
    expect((await f.request("/annotations/" + annotation.data.id, "PUT", { site_id: "site-0.test", text: "Deploy 2" })).status).toBe(200);
    expect((await f.request("/annotations/" + annotation.data.id, "DELETE", { site_id: "site-0.test" })).status).toBe(200);
    expect((await f.request("/shared-links", "PUT", { site_id: "site-0.test", name: "Board" })).status).toBe(200);
    expect((await f.request("/site-1.test", "PUT", { timezone: "Asia/Shanghai" })).status).toBe(200);
    expect((await f.request("/site-2.test", "DELETE", {})).status).toBe(200);
    // Role checks still bind the key: an issuer who is no longer an administrator loses it.
    f.db.sqlite.query("UPDATE memberships SET role='viewer' WHERE team_id=? AND user_id='owner'").run(f.team.id);
    expect((await f.request("")).status).toBe(401);
  } finally {
    f.db.close();
  }
});
