import { expect, test } from "bun:test";
import { Elysia } from "elysia";
import { ControlDatabase } from "@evumi/db";
import { errorHandler } from "../middleware/error-handler";
import type { ServerServices } from "../services";
import { UserRateLimit, sdkModule } from "./sdk";

function fixture() {
  const db = new ControlDatabase(":memory:");
  for (const id of ["owner", "outsider", "rate"])
    db.sqlite
      .query("INSERT INTO user(id,name,email,email_verified,image,created_at,updated_at) VALUES (?,?,?,0,NULL,0,0)")
      .run(id, id, id + "@example.invalid");
  const team = db.createTeam("owner", "SDK fixtures");
  const other = db.createTeam("outsider", "Other team");
  const site = db.createSite("owner", team.id, "example.test", "UTC");
  const foreign = db.createSite("outsider", other.id, "foreign.test", "UTC");
  const auth = {
    api: {
      getSession: async ({ headers }: { headers: Headers }) => {
        const id = headers.get("x-test-user");
        return id ? { user: { id } } : null;
      },
    },
  };
  const queries: string[] = [];
  const analytics = async (path: string) => {
    queries.push(path);
    return path === "/overview-totals" ? { events: 0 } : {};
  };
  const services = { auth, db, analytics, config: { appUrl: "https://evumi.test" } } as unknown as ServerServices;
  const app = new Elysia({ prefix: "/api", aot: false })
    .use(errorHandler())
    .use(sdkModule(services));
  const call = async (
    path: string,
    init: { method?: string; user?: string | null; body?: unknown; raw?: string } = {},
  ) => {
    const { method = "GET", user = "owner", body, raw } = init;
    const headers: Record<string, string> = {};
    if (user) headers["x-test-user"] = user;
    const payload = raw ?? (body === undefined ? undefined : JSON.stringify(body));
    if (payload !== undefined) headers["content-type"] = "application/json";
    const response = await app.handle(
      new Request("http://localhost/api" + path, { method, headers, body: payload }),
    );
    return { status: response.status, headers: response.headers, data: await response.json() as any };
  };
  return { db, site, foreign, queries, call };
}

const range = () => {
  const end = Date.now();
  return { start: end - 86400000, end };
};

test("rate limit buckets are dropped once they have refilled", () => {
  const limit = new UserRateLimit();
  for (let i = 0; i < 1000; i++) limit.take(`user-${i}`, 0);
  expect(limit.size).toBe(1000);
  limit.take("late", 60001);
  expect(limit.size).toBe(1);
  for (let i = 0; i < 60; i++) limit.take("busy", 60001);
  expect(() => limit.take("busy", 60001)).toThrow();
});

test("meta is public and carries the API version header", async () => {
  const { call } = fixture();
  const response = await call("/sdk/v1/meta", { user: null });
  expect(response.status).toBe(200);
  expect(response.data.api.versions).toEqual(["1.0"]);
  expect(response.headers.get("evumi-api-version")).toBe("1.0");
  expect(response.headers.get("cache-control")).toBe("private, no-store");
});

test("session principal lists and reads its own sites", async () => {
  const { site, call } = fixture();
  const list = await call("/sdk/v1/sites?domain=www.example.test");
  expect(list.status).toBe(200);
  expect(list.data.items).toEqual([
    { id: site.id, domain: "example.test", timezone: "UTC", match: "parent", dataStatus: "empty", lastEventDay: null },
  ]);
  const one = await call(`/sdk/v1/sites/${site.id}`);
  expect(one.status).toBe(200);
  expect(one.data).toEqual({ id: site.id, domain: "example.test", timezone: "UTC", goals: [], features: {} });
});

test("sites require a session", async () => {
  const { call } = fixture();
  const response = await call("/sdk/v1/sites", { user: null });
  expect(response.status).toBe(401);
  expect(response.data.error.code).toBe("unauthorized");
  expect(response.headers.get("evumi-api-version")).toBe("1.0");
});

test("a site in another team is indistinguishable from a missing one", async () => {
  const { foreign, call } = fixture();
  const hidden = await call(`/sdk/v1/sites/${foreign.id}`);
  const missing = await call("/sdk/v1/sites/does-not-exist");
  expect(hidden.status).toBe(404);
  expect(hidden.data.error).toEqual({ code: "not_found", message: "Site not found" });
  expect(missing.status).toBe(404);
  expect(missing.data).toEqual(hidden.data);
});

test("report cards run through the shared report service", async () => {
  const { site, queries, call } = fixture();
  const response = await call(`/sdk/v1/sites/${site.id}/reports/overview`, { method: "POST", body: range() });
  expect(response.status).toBe(200);
  expect(queries).toContain("/overview-card");
  const breakdown = await call(`/sdk/v1/sites/${site.id}/reports/breakdown/source`, { method: "POST", body: range() });
  expect(breakdown.status).toBe(200);
  expect(queries).toContain("/breakdown");
  const pages = await call(`/sdk/v1/sites/${site.id}/reports/details/pages`, { method: "POST", body: range() });
  expect(pages.status).toBe(200);
  expect(queries).toContain("/details");
});

test("unknown cards are not found", async () => {
  const { site, call } = fixture();
  const response = await call(`/sdk/v1/sites/${site.id}/reports/funnel`, { method: "POST", body: range() });
  expect(response.status).toBe(404);
  expect(response.data.error.code).toBe("not_found");
});

test("invalid bodies use the invalid code", async () => {
  const { site, call } = fixture();
  const path = `/sdk/v1/sites/${site.id}/reports/overview`;
  const reversed = await call(path, { method: "POST", body: { start: 5, end: 1 } });
  expect(reversed.status).toBe(400);
  expect(reversed.data.error.code).toBe("invalid");
  const malformed = await call(path, { method: "POST", raw: "{" });
  expect(malformed.status).toBe(400);
  expect(malformed.data.error.code).toBe("invalid");
  const wide = await call(path, { method: "POST", body: { start: 0, end: 400 * 86400000 } });
  expect(wide.status).toBe(400);
  expect(wide.data.error).toEqual({ code: "invalid", message: "Date range must be at most 366 days", field: "end" });
  const goal = await call(`/sdk/v1/sites/${site.id}/reports/breakdown/goal`, { method: "POST", body: range() });
  expect(goal.status).toBe(400);
  expect(goal.data.error.code).toBe("invalid");
});

test("requests beyond the per-user burst are rate limited", async () => {
  const { site, call } = fixture();
  for (let i = 0; i < 60; i++) {
    const response = await call(`/sdk/v1/sites/${site.id}`, { user: "rate" });
    expect(response.status).toBe(404);
  }
  const limited = await call(`/sdk/v1/sites/${site.id}`, { user: "rate" });
  expect(limited.status).toBe(429);
  expect(limited.data.error.code).toBe("rate_limited");
  expect(Number(limited.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
});
