import { afterAll, beforeAll, expect, test } from "bun:test";
import { ControlDatabase } from "@evumi/db";
import type { IngestQueue } from "@evumi/queue";
import type { Receipt } from "@evumi/shared";
import { createApp } from "./server";
import { createIntakeHandler, intakeRoute } from "./intake";
import { intakeAuthHeader, intakeCache, intakeToken, remoteIntakeDirectory, utcDay } from "./services/intake-directory";
import { createAgentClassifier } from "./services/ua-classifier";
import type { ServerConfig } from "./types";

const config: ServerConfig = {
  appUrl: "https://evumi.test", port: 8787, sqlitePath: ":memory:", redisUrl: "redis://127.0.0.1:9/0",
  analyticsUrl: "http://127.0.0.1:9", analyticsPort: 9, dataDir: "unused", importsDir: "unused",
  authSecret: crypto.randomUUID() + crypto.randomUUID(), internalSecret: crypto.randomUUID() + crypto.randomUUID(),
  trustProxy: false, allowSignup: true,
};
const classifier = createAgentClassifier();
const db = new ControlDatabase(":memory:");
const primaryReceipts: Receipt[] = [];
const primaryApp = createApp({
  config, db, classifier, getPeer: () => "198.51.100.7",
  queue: { async health() {}, async enqueue(batch: Receipt[]) { primaryReceipts.push(...batch); } } as unknown as IngestQueue,
});
const primary = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: request => primaryApp.handle(request) });
const primaryUrl = `http://127.0.0.1:${primary.port}`;
let siteId = "";

beforeAll(async () => {
  const signup = await primaryApp.handle(new Request(config.appUrl + "/api/auth/sign-up/email", {
    method: "POST", headers: { origin: config.appUrl, "content-type": "application/json" },
    body: JSON.stringify({ name: "Owner", email: "intake-owner@example.test", password: crypto.randomUUID() }),
  }));
  expect(signup.status).toBe(200);
  const { user } = await signup.json();
  const team = db.teams(user.id)[0]!;
  siteId = db.createSite(user.id, team.id, "replica.test", "UTC").id;
});
afterAll(async () => { await primary.stop(true); classifier.close(); db.close(); });

type Directory = Parameters<typeof createIntakeHandler>[0]["directory"];
function replica(directory: Directory = remoteIntakeDirectory({ primaryUrl, secret: config.internalSecret })) {
  const receipts: Receipt[] = [];
  const handler = createIntakeHandler({
    config, classifier, getPeer: () => "198.51.100.7", directory,
    queue: { async health() {}, async enqueue(batch: Receipt[]) { receipts.push(...batch); } },
  });
  return { handler: (request: Request) => Promise.resolve(handler(request)), receipts };
}
const event = (url = "https://intake.example.test/api/event", domain = "replica.test") => new Request(url, {
  method: "POST",
  headers: { "content-type": "application/json", "user-agent": "Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/129.0 Safari/537.36", origin: "https://replica.test" },
  body: JSON.stringify({ n: "pageview", d: domain, u: `https://${domain}/pricing` }),
});
const offline = (async () => { throw new Error("offline"); }) as unknown as typeof fetch;

test("a replica answers only collection, tracker assets and health", () => {
  const cases: [string, string, boolean][] = [
    ["POST", "/api/event", true], ["OPTIONS", "/api/event/", true], ["GET", "/api/event", false],
    ["GET", "/js/script.js", true], ["HEAD", "/sdk/evumi.tgz", true], ["GET", "/js/a/b.js", false], ["POST", "/js/script.js", false],
    ["GET", "/health/live", true], ["GET", "/health/ready", true], ["GET", "/_evumi/ready", true], ["GET", "/health/reports", false],
    ["GET", "/_evumi/intake/site", false], ["POST", "/_evumi/intake/sequence", false], ["POST", "/_evumi/handoff", false],
    ["GET", "/", false], ["GET", "/login", false], ["POST", "/api/auth/sign-in/email", false], ["GET", "/api/v1/sites", false], ["POST", "/api/mcp", false],
  ];
  for (const [method, path, local] of cases) expect([method, path, intakeRoute(method, path)]).toEqual([method, path, local]);

  // Validated CUSTOM_EVENT_PATH and CUSTOM_SCRIPT_PATH are accepted by intakeRoute.
  const custom = { customEventPath: "/e", customScriptPath: "/s" };
  expect(intakeRoute("POST", "/e", custom)).toBe(true);
  expect(intakeRoute("OPTIONS", "/e/", custom)).toBe(true);
  expect(intakeRoute("GET", "/e", custom)).toBe(false);
  expect(intakeRoute("GET", "/s/script.js", custom)).toBe(true);
  expect(intakeRoute("HEAD", "/s/LICENSE", custom)).toBe(true);
  expect(intakeRoute("GET", "/s/a/b.js", custom)).toBe(false);
  expect(intakeRoute("POST", "/s/script.js", custom)).toBe(false);
  expect(intakeRoute("GET", "/s/", custom)).toBe(false);
  expect(() => intakeRoute("POST", "/api/event", { customEventPath: "/api" })).toThrow();
  expect(() => intakeRoute("GET", "/js/script.js", { customScriptPath: "/api" })).toThrow();
});

test("a replica handles validated CUSTOM_EVENT_PATH and CUSTOM_SCRIPT_PATH end-to-end", async () => {
  const receipts: Receipt[] = [];
  const handler = createIntakeHandler({
    config,
    classifier,
    getPeer: () => "198.51.100.7",
    directory: remoteIntakeDirectory({ primaryUrl, secret: config.internalSecret }),
    queue: { async health() {}, async enqueue(batch: Receipt[]) { receipts.push(...batch); } },
    customEventPath: "/collect",
    customScriptPath: "/assets-js",
  });
  const postRes = await handler(event("https://intake.example.test/collect"));
  expect(postRes.status).toBe(202);
  expect(receipts).toHaveLength(1);
  const optRes = await handler(new Request("https://intake.example.test/collect", { method: "OPTIONS" }));
  expect(optRes.status).toBe(204);
  const scriptRes = await handler(new Request("https://intake.example.test/assets-js/LICENSE"));
  expect(scriptRes.status).toBe(200);
  const blocked = await handler(new Request("https://intake.example.test/assets-js/a/b.js"));
  expect(blocked.status).toBe(404);
});

test("everything else is 404 and never reaches the primary", async () => {
  let calls = 0;
  const counting = (async () => { calls++; return new Response("leak"); }) as unknown as typeof fetch;
  const { handler } = replica(remoteIntakeDirectory({ primaryUrl, secret: config.internalSecret, fetch: counting }));
  const auth = { [intakeAuthHeader]: intakeToken(config.internalSecret) };
  for (const [method, path] of [["GET", "/"], ["GET", "/api/sites"], ["POST", "/api/auth/sign-in/email"], ["GET", "/api/event"],
    ["GET", "/_evumi/intake/site?domain=replica.test"], ["POST", "/_evumi/intake/sequence?count=10"], ["GET", "/_evumi/owner"], ["GET", "/health/reports"]] as const) {
    const response = await handler(new Request("https://intake.example.test" + path, { method, headers: { ...auth, cookie: "session=1" } }));
    expect([path, response.status]).toEqual([path, 404]);
    expect(response.headers.get("cache-control")).toBe("no-store");
  }
  expect(calls).toBe(0);
});

test("a replica accepts events with the primary's site, salts, visitor identity and sequence counter", async () => {
  const { handler, receipts } = replica();
  const response = await handler(event());
  expect(response.status).toBe(202);
  expect(response.headers.get("access-control-allow-origin")).toBe("*");
  const direct = await primaryApp.handle(event(config.appUrl + "/api/event"));
  expect(direct.status).toBe(202);
  expect(receipts).toHaveLength(1);
  expect(receipts[0]).toMatchObject({ siteId, pathname: "/pricing" });
  // Same IP, User-Agent, domain and day on two instances must be the same visitor.
  expect(receipts[0]!.visitorId).toBe(primaryReceipts.at(-1)!.visitorId);
  expect(receipts[0]!.previousVisitorId).toBe(primaryReceipts.at(-1)!.previousVisitorId);
  // The replica drew from a block reserved on the primary's SQLite counter; the primary continues after it.
  const replicaSequence = Number(receipts[0]!.sequence);
  const primarySequence = Number(primaryReceipts.at(-1)!.sequence);
  expect(primarySequence).toBeGreaterThan(replicaSequence + intakeCache.sequenceBlock - 2);
  expect((await handler(event())).status).toBe(202);
  expect(Number(receipts[1]!.sequence)).toBe(replicaSequence + 1);
  const preflight = await handler(new Request("https://intake.example.test/api/event", { method: "OPTIONS", headers: { "access-control-request-method": "POST" } }));
  expect(preflight.status).toBe(204);
});

test("unknown sites are dropped without reserving sequence values or salts", async () => {
  const paths: string[] = [];
  const spy = ((url: URL, init: RequestInit) => { paths.push(url.pathname); return fetch(url, init); }) as unknown as typeof fetch;
  const { handler, receipts } = replica(remoteIntakeDirectory({ primaryUrl, secret: config.internalSecret, fetch: spy }));
  const response = await handler(event(undefined, "unknown.test"));
  expect(response.status).toBe(202);
  expect(response.headers.get("x-plausible-dropped")).toBe("1");
  expect(receipts).toHaveLength(0);
  expect(paths).toEqual(["/_evumi/intake/site"]);
});

test("a replica serves tracker assets and readiness from its own state", async () => {
  const { handler } = replica(remoteIntakeDirectory({ primaryUrl, secret: config.internalSecret, fetch: offline }));
  expect((await handler(new Request("https://intake.example.test/js/missing.js"))).status).toBe(404);
  expect((await handler(new Request("https://intake.example.test/js/script.js"))).status).not.toBe(503);
  expect((await handler(new Request("https://intake.example.test/health/live"))).status).toBe(200);
  expect((await handler(new Request("https://intake.example.test/health/ready"))).status).toBe(503);
  const ready = replica();
  expect((await ready.handler(new Request("https://intake.example.test/health/ready"))).status).toBe(200);
  expect((await ready.handler(new Request("https://intake.example.test/_evumi/ready"))).status).toBe(200);
});

test("the primary's internal endpoint requires the derived token and bounds reservations", async () => {
  const call = (path: string, headers: Record<string, string> = {}, method = "GET") =>
    primaryApp.handle(new Request(config.appUrl + path, { method, headers }));
  for (const [path, method] of [["/_evumi/intake/site?domain=replica.test", "GET"], ["/_evumi/intake/salts?at=1", "GET"], ["/_evumi/intake/sequence?count=10", "POST"]] as const) {
    expect((await call(path, {}, method)).status).toBe(404);
    expect((await call(path, { [intakeAuthHeader]: "x".repeat(64) }, method)).status).toBe(404);
    expect((await call(path, { [intakeAuthHeader]: config.internalSecret }, method)).status).toBe(404);
    expect((await call(path, { [intakeAuthHeader]: intakeToken("another-secret-of-at-least-32-characters") }, method)).status).toBe(404);
  }
  const auth = { [intakeAuthHeader]: intakeToken(config.internalSecret) };
  const found = await call("/_evumi/intake/site?domain=replica.test", auth);
  expect(found.status).toBe(200);
  expect(found.headers.get("cache-control")).toBe("no-store");
  expect((await found.json()).site).toMatchObject({ site: { id: siteId, domain: "replica.test" }, preferences: { collectionEnabled: true } });
  expect(await (await call("/_evumi/intake/site?domain=unknown.test", auth)).json()).toEqual({ site: null });
  expect((await call(`/_evumi/intake/salts?at=${Date.now() - 3 * 86_400_000}`, auth)).status).toBe(400);
  const now = Date.now();
  const salts = await (await call(`/_evumi/intake/salts?at=${now}`, auth)).json();
  expect(salts.days[0]).toBe(utcDay(now));
  expect(salts.salts).toEqual(db.salts(now));
  for (const count of ["0", "-5", "1.5", "x", String(intakeCache.maxSequenceBlock + 1)])
    expect((await call(`/_evumi/intake/sequence?count=${count}`, auth, "POST")).status).toBe(400);
  const { last } = await (await call("/_evumi/intake/sequence?count=50", auth, "POST")).json();
  // Primary's local block stays intact and strictly disjoint from the replica's reserved [last-49..last].
  const primaryNext = Number(db.nextSequence());
  expect(primaryNext).toBeLessThan(last - 49);
  const { last: nextLast } = await (await call("/_evumi/intake/sequence?count=50", auth, "POST")).json();
  expect(nextLast).toBe(last + 50);
  expect((await call("/_evumi/intake/sequence?count=50", auth, "GET")).status).toBe(404);
});

function scripted() {
  let clock = Date.parse("2026-11-04T12:00:00Z");
  const calls: string[] = [];
  let down = false;
  let counter = 0;
  const site = { site: { id: "s1", teamId: "t1", domain: "a.test" }, preferences: { allowedDomains: [], collectionEnabled: true } };
  const fake = (async (url: URL) => {
    calls.push(url.pathname + "?" + url.searchParams.toString());
    if (down) throw new Error("down");
    if (url.pathname.endsWith("/site")) return Response.json({ site: url.searchParams.get("domain") === "a.test" ? site : null });
    if (url.pathname.endsWith("/sequence")) return Response.json({ last: counter += Number(url.searchParams.get("count")) });
    const at = Number(url.searchParams.get("at"));
    return Response.json({ days: [utcDay(at), utcDay(at - 86_400_000)], salts: [utcDay(at).padEnd(40, "s"), utcDay(at - 86_400_000).padEnd(40, "p")] });
  }) as unknown as typeof fetch;
  const directory = remoteIntakeDirectory({ primaryUrl: "http://primary.internal:8787", secret: "s".repeat(32), fetch: fake, now: () => clock });
  return { directory, calls, advance: (ms: number) => { clock += ms; }, now: () => clock, setDown: (value: boolean) => { down = value; } };
}

test("site configuration is cached briefly, refreshed, and served stale only for known sites", async () => {
  const s = scripted();
  expect((await s.directory.site("a.test"))?.site.id).toBe("s1");
  expect(await s.directory.site("a.test")).not.toBeNull();
  expect(s.calls).toHaveLength(1);
  s.advance(intakeCache.siteFreshMs + 1);
  await s.directory.site("a.test");
  expect(s.calls).toHaveLength(2);
  // Primary outage: a known site keeps collecting within the stale window.
  s.setDown(true);
  s.advance(intakeCache.siteFreshMs + 1);
  expect((await s.directory.site("a.test"))?.site.id).toBe("s1");
  s.advance(intakeCache.siteStaleMs);
  await expect(s.directory.site("a.test")).rejects.toMatchObject({ status: 503 });
  s.setDown(false);
  // Unknown sites are cached for a shorter time and never served stale.
  expect(await s.directory.site("missing.test")).toBeNull();
  const before = s.calls.length;
  s.advance(intakeCache.missingFreshMs - 1);
  expect(await s.directory.site("missing.test")).toBeNull();
  expect(s.calls).toHaveLength(before);
  s.advance(2);
  s.setDown(true);
  await expect(s.directory.site("missing.test")).rejects.toMatchObject({ status: 503 });
});

test("concurrent lookups share one primary request and the cache stays bounded", async () => {
  const s = scripted();
  await Promise.all(Array.from({ length: 20 }, () => s.directory.site("a.test")));
  expect(s.calls).toHaveLength(1);
  const max = intakeCache.maxSites;
  intakeCache.maxSites = 5;
  try {
    for (let i = 0; i < 12; i++) await s.directory.site(`d${i}.test`);
    expect(s.directory.stats().sites).toBe(5);
  } finally { intakeCache.maxSites = max; }
});

test("salts come only from the primary and are cached per UTC day", async () => {
  const s = scripted();
  s.setDown(true);
  await expect(s.directory.salts(s.now())).rejects.toMatchObject({ status: 503 });
  s.setDown(false);
  const today = await s.directory.salts(s.now());
  expect(today[0].startsWith(utcDay(s.now()))).toBe(true);
  s.setDown(true);
  // The whole day stays valid through an outage, including the late-event grace period.
  s.advance(11 * 3_600_000);
  expect(await s.directory.salts(s.now())).toEqual(today);
  s.advance(3_600_000);
  await expect(s.directory.salts(s.now())).rejects.toMatchObject({ status: 503 });
  expect(await s.directory.salts(s.now() - 3_600_000 - 60_000)).toEqual(today);
  s.setDown(false);
  const tomorrow = await s.directory.salts(s.now());
  expect(tomorrow[1]).toBe(today[0].replace(/s+$/, "").padEnd(40, "p"));
});

test("sequence values are handed out locally from reserved blocks", async () => {
  const s = scripted();
  const block = intakeCache.sequenceBlock;
  intakeCache.sequenceBlock = 3;
  try {
    // Concurrent takers share one reservation.
    const [a, b] = await Promise.all([s.directory.sequence(2), s.directory.sequence(1)]);
    expect([...a, ...b].sort()).toEqual(["1", "2", "3"]);
    expect(s.calls.filter(call => call.startsWith("/_evumi/intake/sequence"))).toEqual(["/_evumi/intake/sequence?count=3"]);
    // Exhausted: the next take reserves a new block.
    expect(await s.directory.sequence(4)).toEqual(["4", "5", "6", "7"]);
    expect(s.directory.stats().sequence).toBe(2);
    s.setDown(true);
    expect(await s.directory.sequence(2)).toEqual(["8", "9"]);
    await expect(s.directory.sequence(1)).rejects.toMatchObject({ status: 503 });
  } finally { intakeCache.sequenceBlock = block; }
});

test("a replica answers 503 rather than inventing salts or sequence values", async () => {
  // Site configuration is reachable, salts are not.
  const noSalts = ((url: URL, init: RequestInit) => url.pathname.endsWith("/salts") ? Promise.reject(new Error("offline")) : fetch(url, init)) as unknown as typeof fetch;
  const a = replica(remoteIntakeDirectory({ primaryUrl, secret: config.internalSecret, fetch: noSalts }));
  const response = await a.handler(event());
  expect(response.status).toBe(503);
  expect(response.headers.get("retry-after")).toBe("1");
  expect(a.receipts).toHaveLength(0);
  const noSequence = ((url: URL, init: RequestInit) => url.pathname.endsWith("/sequence") ? Promise.reject(new Error("offline")) : fetch(url, init)) as unknown as typeof fetch;
  const b = replica(remoteIntakeDirectory({ primaryUrl, secret: config.internalSecret, fetch: noSequence }));
  expect((await b.handler(event())).status).toBe(503);
  expect(b.receipts).toHaveLength(0);
  expect((await replica(remoteIntakeDirectory({ primaryUrl, secret: config.internalSecret, fetch: offline })).handler(event())).status).toBe(503);
});

test("a replica with a wrong secret cannot read configuration", async () => {
  const directory = remoteIntakeDirectory({ primaryUrl, secret: "wrong-secret-wrong-secret-wrong-secret" });
  await expect(directory.site("replica.test")).rejects.toMatchObject({ status: 503 });
  await expect(directory.salts(Date.now())).rejects.toMatchObject({ status: 503 });
  await expect(directory.sequence(1)).rejects.toMatchObject({ status: 503 });
});

test("the primary URL must be a plain origin", () => {
  for (const bad of ["", "ftp://primary", "http://user:pw@primary", "http://primary/base", "http://primary/?x=1"])
    expect(() => remoteIntakeDirectory({ primaryUrl: bad, secret: "s".repeat(32) })).toThrow("EVUMI_PRIMARY_URL");
});

test("intake modules never load the control database, auth or dashboard", async () => {
  const proc = Bun.spawn([process.execPath, "-e", `
    await import(${JSON.stringify(import.meta.dir + "/intake.ts")});
    const loaded = Object.keys(require.cache);
    console.log(JSON.stringify(loaded.filter(p => /drizzle-orm|better-auth|@evumi\\/auth|packages\\/db\\/src\\/index|apps\\/web|module\\/web|services\\/index/.test(p))));
  `], { stdout: "pipe", stderr: "pipe" });
  const out = await new Response(proc.stdout).text();
  expect(await proc.exited).toBe(0);
  expect(JSON.parse(out.trim().split("\n").at(-1)!)).toEqual([]);
});
