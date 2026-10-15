import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ControlDatabase } from "@evumi/db";
import type { IngestQueue, ImportQueue } from "@evumi/queue";
import type { Receipt } from "@evumi/shared";
import { createApp } from "./server";
import { ImportService } from "./services/imports";
import type { ServerConfig } from "./types";

async function fixture() {
  const db = new ControlDatabase(":memory:");
  const directory = mkdtempSync(join(tmpdir(), "evumi-modules-"));
  const receipts: Receipt[] = [];
  const queries: { path: string; body: Record<string, unknown> }[] = [];
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === "/health") return Response.json({ status: "ok" });
      queries.push({
        path,
        body: (await request.json()) as Record<string, unknown>,
      });
      return Response.json({ received: true });
    },
  });
  const config: ServerConfig = {
    appUrl: "http://localhost:8787",
    port: 8787,
    sqlitePath: ":memory:",
    redisUrl: "redis://localhost:6379",
    analyticsUrl: `http://127.0.0.1:${upstream.port}`,
    analyticsPort: upstream.port!,
    dataDir: directory,
    importsDir: directory,
    authSecret: crypto.randomUUID() + crypto.randomUUID(),
    internalSecret: crypto.randomUUID(),
    trustProxy: false,
    allowSignup: true,
  };
  const queue = {
    async health() {},
    async enqueue(batch: Receipt[]) {
      receipts.push(...batch);
    },
  } as unknown as IngestQueue;
  const importQueue = {
    async add() {},
    async close() {},
  } as unknown as ImportQueue;
  const imports = new ImportService(db, importQueue, directory);
  const app = createApp({ config, db, queue, imports });
  let cookie = "";
  const request = (path: string, init: RequestInit = {}) =>
    app.handle(new Request(config.appUrl + path, init));
  const call = (path: string, init: RequestInit = {}) =>
    request(path, { ...init, headers: { cookie, ...init.headers } });
  const json = (body: unknown): RequestInit => ({
    method: "POST",
    headers: { "content-type": "application/json", origin: config.appUrl },
    body: JSON.stringify(body),
  });
  const signup = await request(
    "/api/auth/sign-up/email",
    json({
      name: "Owner",
      email: "owner@example.test",
      password: crypto.randomUUID(),
    }),
  );
  expect(signup.status).toBe(200);
  cookie = signup.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");
  expect(cookie).toContain("mizu.session_token");
  const me = await (await call("/api/me")).json();
  const team = me.teams[0];
  const created = await call(
    "/api/sites",
    json({ teamId: team.id, domain: "modules.test", timezone: "UTC" }),
  );
  expect(created.status).toBe(200);
  const site = await created.json();
  return {
    db,
    directory,
    receipts,
    queue,
    queries,
    request,
    call,
    json,
    site,
    team,
    async close() {
      await imports.dispatch();
      await imports.close();
      await upstream.stop(true);
      db.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

test("nested module session guards protect private routes without leaking into collection, auth, or Bearer APIs", async () => {
  const f = await fixture();
  try {
    for (const path of [
      "/api/me",
      `/api/teams/${f.team.id}/api-keys`,
      ...[
        "settings",
        "goals",
        "funnels",
        "google",
        "imports",
        "ce-imports",
      ].map((name) => `/api/sites/${f.site.id}/${name}`),
    ]) {
      const response = await f.request(path);
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: "Please sign in" });
    }
    expect((await f.request("/health/ready")).status).toBe(200);
    expect(await (await f.request("/api/public-config")).json()).toEqual({
      allowSignup: true,
    });
    for (const path of [
      "/api/v1/sites",
      "/api/v1/stats/aggregate?site_id=modules.test",
    ]) {
      const response = await f.call(path);
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: "Invalid API key" });
    }
    const input = {
      n: "pageview",
      d: "modules.test",
      u: "https://modules.test/docs",
    };
    const event = await f.request("/api/event", {
      method: "POST",
      headers: { origin: "https://modules.test", "content-type": "text/plain" },
      body: JSON.stringify(input),
    });
    expect(event.status).toBe(202);
    expect(event.headers.get("access-control-allow-origin")).toBe("*");
    expect(f.receipts).toHaveLength(1);
    expect(f.receipts[0]!.siteId).toBe(f.site.id);
    const invalid = await f.request("/api/event", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "{",
    });
    expect(invalid.status).toBe(400);
    expect(invalid.headers.get("access-control-allow-origin")).toBe("*");
    expect((await f.request("/api/event", { method: "OPTIONS" })).status).toBe(
      204,
    );
  } finally {
    await f.close();
  }
});

test("origin and tenant checks survive module composition, including goals, settings and reports", async () => {
  const f = await fixture();
  try {
    const path = `/api/sites/${f.site.id}`;
    const body = { name: "Signup", kind: "event", value: "Signup" };
    const forbidden = await f.call(path + "/goals", {
      ...f.json(body),
      headers: {
        "content-type": "application/json",
        origin: "https://foreign.test",
      },
    });
    expect(forbidden.status).toBe(403);
    const saved = await f.call(path + "/goals", f.json(body));
    expect(saved.status).toBe(200);
    const goals = await (await f.call(path + "/goals")).json();
    expect(goals.map((goal: { name: string }) => goal.name)).toEqual([
      "Signup",
    ]);
    const settings = await (await f.call(path + "/settings")).json();
    expect(settings.canManage).toBe(true);
    expect(settings.site.id).toBe(f.site.id);
    const before = f.queries.length;
    const scope = {
      report: "overview",
      start: Date.now() - 86400000,
      end: Date.now(),
      teamId: "forged-team",
      siteId: "forged-site",
    };
    expect((await f.call(path + "/report", f.json(scope))).status).toBe(200);
    expect(f.queries.at(-1)).toMatchObject({
      path: "/overview",
      body: { teamId: f.team.id, siteId: f.site.id, timezone: "UTC" },
    });
    expect(
      (await f.call("/api/sites/not-owned/report", f.json(scope))).status,
    ).toBe(404);
    expect(f.queries).toHaveLength(before + 1);
    const invalid = await f.call(path + "/goals", { ...f.json({}), body: "{" });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toEqual({ error: "Invalid request" });
    expect((await f.request("/api/not-registered")).status).toBe(404);
  } finally {
    await f.close();
  }
});

test("authenticated upload routes pass the original bytes to the import service", async () => {
  const f = await fixture();
  try {
    const content = "date,visitors,pageviews\n2024-01-01,10,20\n";
    const path = `/api/sites/${f.site.id}/imports`;
    const created = await f.call(
      path,
      f.json({
        filename: "imported_visitors_20240101_20240101.csv",
        bytes: Buffer.byteLength(content),
        timezone: "UTC",
      }),
    );
    expect(created.status).toBe(200);
    const { id } = await created.json();
    const response = await f.call(`${path}/${id}/upload`, {
      method: "PUT",
      headers: { "content-type": "text/csv" },
      body: content,
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ id, state: "queued" });
    expect(readFileSync(join(f.directory, id, "source.bin"), "utf8")).toBe(
      content,
    );
    const retry = await f.call(`${path}/${id}/upload`, {
      method: "PUT",
      body: content,
    });
    expect(await retry.json()).toEqual({
      id,
      state: "queued",
      alreadyAccepted: true,
    });
  } finally {
    await f.close();
  }
});

test("CORS separates public events and Electron null origins from credentialed management requests", async () => {
  const f = await fixture();
  try {
    const input = {
      n: "pageview",
      d: "modules.test",
      u: "https://modules.test/docs",
    };
    for (const path of ["/api/event", "/api/event/"]) {
      for (const origin of ["https://external.test", "null"]) {
        const preflight = await f.request(path, {
          method: "OPTIONS",
          headers: {
            origin,
            "access-control-request-method": "POST",
            "access-control-request-headers": "Content-Type",
          },
        });
        expect(preflight.status).toBe(204);
        expect(preflight.headers.get("access-control-allow-origin")).toBe("*");
        expect(preflight.headers.has("access-control-allow-credentials")).toBe(
          false,
        );
        const event = await f.request(path, {
          ...f.json(input),
          headers: { origin, "content-type": "application/json" },
        });
        expect(event.status).toBe(202);
        expect(event.headers.get("access-control-allow-origin")).toBe("*");
        expect(event.headers.has("access-control-allow-credentials")).toBe(
          false,
        );
      }
      for (const headers of [
        { "access-control-request-method": "DELETE" },
        {
          "access-control-request-method": "POST",
          "access-control-request-headers": "Authorization",
        },
      ] as Record<string, string>[]) {
        expect(
          (
            await f.request(path, {
              method: "OPTIONS",
              headers: { origin: "https://external.test", ...headers },
            })
          ).status,
        ).toBe(403);
      }
    }
    const sitePath = `/api/sites/${f.site.id}/settings`;
    for (const origin of [
      "null",
      "https://external.test",
      "http://localhost:8787.evil.test",
    ]) {
      for (const method of ["OPTIONS", "GET", "PUT"]) {
        const response = await f.call(sitePath, {
          method,
          headers: {
            origin,
            ...(method === "OPTIONS"
              ? { "access-control-request-method": "PUT" }
              : {}),
          },
        });
        expect(response.status).toBe(403);
        expect(response.headers.has("access-control-allow-origin")).toBe(false);
        expect(response.headers.has("access-control-allow-credentials")).toBe(
          false,
        );
      }
    }
    const trusted = "http://localhost:8787";
    const allowed = await f.request(sitePath, {
      method: "OPTIONS",
      headers: {
        origin: trusted,
        "access-control-request-method": "PUT",
        "access-control-request-headers": "Content-Type, Authorization",
      },
    });
    expect(allowed.status).toBe(204);
    expect(allowed.headers.get("access-control-allow-origin")).toBe(trusted);
    expect(allowed.headers.get("access-control-allow-credentials")).toBe(
      "true",
    );
    expect(allowed.headers.get("vary")).toContain("Origin");
    const denied = await f.request(sitePath, {
      method: "OPTIONS",
      headers: {
        origin: trusted,
        "access-control-request-method": "PUT",
        "access-control-request-headers": "X-Arbitrary",
      },
    });
    expect(denied.status).toBe(403);
    for (const path of ["/api/me", "/api/not-registered"]) {
      const error = await f.request(path, { headers: { origin: trusted } });
      expect([401, 404]).toContain(error.status);
      expect(error.headers.get("access-control-allow-origin")).toBe(trusted);
      expect(error.headers.get("vary")).toBe("Origin");
    }
    f.queue.enqueue = async () => {
      throw new Error("Queue unavailable");
    };
    const failedEvent = await f.request("/api/event", {
      ...f.json(input),
      headers: { origin: "null", "content-type": "application/json" },
    });
    expect(failedEvent.status).toBe(500);
    expect(failedEvent.headers.get("access-control-allow-origin")).toBe("*");
    expect(failedEvent.headers.has("access-control-allow-credentials")).toBe(
      false,
    );
  } finally {
    await f.close();
  }
});
