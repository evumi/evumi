import { afterAll, expect, spyOn, test } from "bun:test";
import { Elysia } from "elysia";
import { ControlDatabase, authenticateApiKey, createApiKey, listApiKeys, revokeApiKey, savePreferences, sitePreferences } from "@evumi/db";
import { ApiRateLimitError } from "@evumi/db";
import { HttpError, type BotReceipt } from "@evumi/shared";
import { crawlsModule } from "./module/crawls";
import { CRAWL_MAX_RECORDS, crawlPath } from "./services/crawls";
import { createAgentClassifier } from "./services/ua-classifier";

const GPT = "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2; +https://openai.com/gptbot)";
const CLAUDE = "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ClaudeBot/1.0; +claudebot@anthropic.com)";
const SEARCH = "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; OAI-SearchBot/1.0; +https://openai.com/searchbot";
const HUMAN = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15";
const GOOGLEBOT = "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)";
const classifier = createAgentClassifier();
afterAll(() => classifier.close());

function fixture(enqueue: (events: BotReceipt[]) => Promise<boolean> = async () => true) {
  const db = new ControlDatabase(":memory:");
  for (const id of ["owner", "viewer"])
    db.sqlite.query("INSERT INTO user(id,name,email,email_verified,image,created_at,updated_at) VALUES (?,?,?,0,NULL,0,0)").run(id, id, id + "@example.invalid");
  const team = db.createTeam("owner", "Crawl team"), other = db.createTeam("owner", "Other team");
  const site = db.createSite("owner", team.id, "crawl.test", "UTC");
  const outside = db.createSite("owner", other.id, "outside.test", "UTC");
  const queued: BotReceipt[][] = [];
  const bots = { enqueue: async (events: BotReceipt[]) => { queued.push(events); return enqueue(events); } };
  const app = new Elysia({ prefix: "/api" })
    .onError(({ error, set }) => {
      const resolved = error instanceof HttpError ? error : error instanceof Error && error.cause instanceof HttpError ? error.cause : error;
      set.status = resolved instanceof HttpError ? resolved.status : resolved instanceof Error && resolved.name === "ValidationError" ? 400 : 500;
      return { error: resolved instanceof Error ? resolved.message : "failed" };
    })
    .use(crawlsModule({ db, bots, classifier } as never));
  const keys = {
    crawls: createApiKey(db, "owner", team.id, { name: "crawl", kind: "crawls" }),
    stats: createApiKey(db, "owner", team.id, { name: "stats" }),
    sites: createApiKey(db, "owner", team.id, { name: "sites", kind: "sites" }),
  };
  const post = (body: unknown, token: string | null = keys.crawls.token, headers: Record<string, string> = {}) =>
    app.handle(new Request("http://localhost/api/v1/crawls", {
      method: "POST",
      headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}), ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }));
  const record = (over: Record<string, unknown> = {}) => ({ timestamp: Date.now() - 1000, path: "/pricing", status: 200, user_agent: GPT, ...over });
  const batch = (records: unknown[], over: Record<string, unknown> = {}) => ({ batch_id: "batch-0001", site_id: "crawl.test", records, ...over });
  return { db, team, site, outside, keys, post, record, batch, queued };
}

test("crawler keys write crawl records and nothing else, and other key kinds cannot", async () => {
  const f = fixture();
  try {
    expect((await f.post(f.batch([f.record()]))).status).toBe(202);
    for (const kind of ["stats", "sites"] as const) expect((await f.post(f.batch([f.record()]), f.keys[kind].token)).status).toBe(403);
    expect((await f.post(f.batch([f.record()]), null)).status).toBe(401);
    expect((await f.post(f.batch([f.record()]), "evumi_" + "x".repeat(43))).status).toBe(401);
    // Every other API rejects a crawler key as an invalid credential.
    expect(() => authenticateApiKey(f.db, "Bearer " + f.keys.crawls.token)).toThrow("Invalid API key");
    expect(f.keys.crawls.kind).toBe("crawls");
    expect(listApiKeys(f.db, "owner", f.team.id).map((key) => key.kind).sort()).toEqual(["crawls", "sites", "stats"]);
    revokeApiKey(f.db, "owner", f.team.id, f.keys.crawls.id);
    expect((await f.post(f.batch([f.record()]))).status).toBe(401);
  } finally { f.db.close(); }
});

test("a key reaches only its own team's and its selected sites", async () => {
  const f = fixture();
  try {
    expect((await f.post(f.batch([f.record()], { site_id: "outside.test" }))).status).toBe(404);
    const second = f.db.createSite("owner", f.team.id, "second.test", "UTC");
    const scoped = createApiKey(f.db, "owner", f.team.id, { name: "scoped", kind: "crawls", siteIds: [f.site.id] });
    expect((await f.post(f.batch([f.record()], { site_id: second.domain }), scoped.token)).status).toBe(404);
    expect((await f.post(f.batch([f.record()]), scoped.token)).status).toBe(202);
  } finally { f.db.close(); }
});

test("an issuer locked out of the console by the team's two-factor requirement still has a working key", async () => {
  const f = fixture();
  try {
    f.db.sqlite.query("UPDATE teams SET require_two_factor=1 WHERE id=?").run(f.team.id);
    expect(() => f.db.site("owner", f.site.id)).toThrow("requires two-factor authentication");
    expect((await f.post(f.batch([f.record()]))).status).toBe(202);
    f.db.sqlite.query("UPDATE memberships SET role='viewer' WHERE team_id=? AND user_id='owner'").run(f.team.id);
    expect((await f.post(f.batch([f.record()]))).status).toBe(401);
  } finally { f.db.close(); }
});

test("bodies are bounded and only JSON is read", async () => {
  const f = fixture();
  try {
    const big = f.batch([f.record({ user_agent: GPT + " ".repeat(600 * 1024) })]);
    expect((await f.post(big)).status).toBe(413);
    expect((await f.post(f.batch(Array.from({ length: CRAWL_MAX_RECORDS + 1 }, () => f.record())))).status).toBe(400);
    expect((await f.post(f.batch([]))).status).toBe(400);
    expect((await f.post("not json")).status).toBe(400);
    expect((await f.post(f.batch([f.record()]), f.keys.crawls.token, { "content-type": "text/plain" })).status).toBe(415);
    expect((await f.post(f.batch([f.record()], { batch_id: "short" }))).status).toBe(400);
    expect((await f.post({ ...f.batch([f.record()]), team_id: "x" })).status).toBe(400);
    expect(f.queued).toHaveLength(0);
  } finally { f.db.close(); }
});

test("AI crawlers are classified with operator and purpose, everything else is dropped, and nothing raw is queued or logged", async () => {
  const f = fixture();
  const spies = (["log", "warn", "error", "info"] as const).map((name) => spyOn(console, name).mockImplementation(() => {}));
  try {
    const inside = "20.125.66.80", outside = "198.51.100.7";
    const response = await f.post(f.batch([
      f.record({ path: "/a?email=a@b.c&token=secret#frag", ip: inside, bytes: 512 }),
      f.record({ path: "/b", user_agent: GPT, ip: outside, status: 404 }),
      f.record({ path: "/c", user_agent: CLAUDE, ip: "203.0.113.9", status: 301 }),
      f.record({ path: "/d", user_agent: SEARCH }),
      f.record({ user_agent: HUMAN }),
      f.record({ user_agent: GOOGLEBOT }),
      f.record({ status: 99 }),
      f.record({ path: "no-slash" }),
      f.record({ timestamp: Date.now() - 40 * 86400000 }),
      f.record({ timestamp: Date.now() + 3600000 }),
      "garbage",
    ]));
    expect(response.status).toBe(202);
    expect(response.headers.get("x-ratelimit-limit")).toBe("600");
    expect(await response.json()).toEqual({ batch_id: "batch-0001", received: 11, accepted: 4, ignored: 7 });
    const events = f.queued.flat();
    expect(events.map((e) => [e.pathname, e.bot, e.crawl!.operator, e.crawl!.purpose, e.crawl!.status, e.crawl!.verified])).toEqual([
      ["/a", "GPTBot", "OpenAI", "training", 200, true],
      ["/b", "GPTBot", "OpenAI", "training", 404, false],
      ["/c", "ClaudeBot", "Anthropic", "training", 301, false],
      ["/d", "OAI-SearchBot", "OpenAI", "search", 200, false],
    ]);
    expect(events[0]!.crawl!.bytes).toBe(512);
    expect(events[1]!.crawl!.bytes).toBeNull();
    expect(events.every((e) => e.category === "ai_crawler" && e.hostname === "crawl.test" && e.teamId === f.team.id && e.siteId === f.site.id)).toBe(true);
    // Neither addresses, User-Agents nor query strings reach the queue payload or any log.
    const wire = JSON.stringify(f.queued);
    for (const secret of [inside, outside, "203.0.113.9", "Mozilla", "compatible", "token=secret", "a@b.c", "frag"]) expect(wire).not.toContain(secret);
    const logged = JSON.stringify(spies.flatMap((spy) => spy.mock.calls));
    for (const secret of [inside, outside, "Mozilla", "GPTBot"]) expect(logged).not.toContain(secret);
  } finally { spies.forEach((spy) => spy.mockRestore()); f.db.close(); }
});

test("a replayed batch yields the same record identities and a different batch does not", async () => {
  const f = fixture();
  try {
    const body = f.batch([f.record(), f.record({ path: "/two" })]);
    await f.post(body); await f.post(body);
    await f.post({ ...body, batch_id: "batch-0002" });
    const [first, again, other] = f.queued.map((events) => events.map((e) => e.id));
    expect(again).toEqual(first!);
    expect(new Set(first).size).toBe(2);
    expect(other!.some((id) => first!.includes(id))).toBe(false);
  } finally { f.db.close(); }
});

test("a saturated or missing bot buffer asks the sender to retry the same batch", async () => {
  const busy = fixture(async () => false);
  try {
    const response = await busy.post(busy.batch([busy.record()]));
    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("30");
  } finally { busy.db.close(); }
  const f = fixture();
  try {
    // Nothing to enqueue is not an error: a batch of only humans answers 202 and queues nothing.
    expect(await (await f.post(f.batch([f.record({ user_agent: HUMAN })]))).json()).toMatchObject({ accepted: 0, ignored: 1 });
    expect(f.queued).toHaveLength(0);
    // Collection can be paused per site.
    savePreferences(f.db, "owner", f.site.id, { ...sitePreferences(f.db, f.site.id), collectionEnabled: false });
    expect(await (await f.post(f.batch([f.record()]))).json()).toMatchObject({ accepted: 0, ignored: 1 });
    expect(f.queued).toHaveLength(0);
  } finally { f.db.close(); }
});

test("the API key hourly quota applies", () => {
  const f = fixture();
  try {
    const key = f.keys.crawls.token;
    for (let i = 0; i < 600; i++) authenticateApiKey(f.db, "Bearer " + key, Date.now(), "crawls");
    expect(() => authenticateApiKey(f.db, "Bearer " + key, Date.now(), "crawls")).toThrow(ApiRateLimitError);
  } finally { f.db.close(); }
});

test("only a path is kept, never the query string or fragment", () => {
  expect(crawlPath("/a/b?x=1#y")).toBe("/a/b");
  expect(crawlPath("https://crawl.test/p?q=1")).toBe("/p");
  expect(crawlPath("relative")).toBeNull();
  expect(crawlPath("/bad\u0000")).toBeNull();
  expect(crawlPath("/" + "x".repeat(2001))).toBeNull();
});

test("crawler keys use fail-closed evumi_crawl_ prefix, check issuer role before 403, classify >64 UAs directly, and unwrap IPv4-mapped IPv6", async () => {
  const f = fixture();
  try {
    // Distinct prefix so earlier releases' evumi_<43> regex cannot accept a crawler key as a stats key.
    expect(f.keys.crawls.token).toMatch(/^evumi_crawl_[A-Za-z0-9_-]{43}$/);
    expect(/^Bearer (?:evumi|mizu)_[A-Za-z0-9_-]{43}$/i.test("Bearer " + f.keys.crawls.token)).toBe(false);

    // Demoted issuer of a stats key gets 401 (not 403 wrong-kind leak).
    const editor = "editor";
    f.db.sqlite.query("INSERT INTO user(id,name,email,email_verified,image,created_at,updated_at) VALUES (?,?,?,0,NULL,0,0)").run(editor, editor, "editor@example.invalid");
    f.db.sqlite.query("INSERT INTO memberships(team_id,user_id,role,created_at) VALUES (?,?,'editor',0)").run(f.team.id, editor);
    const editorStats = createApiKey(f.db, editor, f.team.id, { name: "ed-stats" });
    f.db.sqlite.query("UPDATE memberships SET role='viewer' WHERE team_id=? AND user_id=?").run(f.team.id, editor);
    expect((await f.post(f.batch([f.record()]), editorStats.token)).status).toBe(401);

    // >64 distinct User-Agents are not truncated, and IPv4-mapped IPv6 addresses verify against IPv4 CIDRs.
    const spy = spyOn(classifier, "classify");
    try {
      const records = [
        ...Array.from({ length: 80 }, (_, i) => f.record({ user_agent: `CustomBrowser/${i}.0` })),
        f.record({ path: "/v6-dotted", user_agent: GPT, ip: "::ffff:20.125.66.80" }),
        f.record({ path: "/v6-hex", user_agent: GPT, ip: "::ffff:147d:4250" }),
      ];
      const res = await f.post(f.batch(records, { batch_id: "batch-many-uas" }));
      expect(res.status).toBe(202);
      expect(await res.json()).toEqual({ batch_id: "batch-many-uas", received: 82, accepted: 2, ignored: 80 });
      expect(spy).not.toHaveBeenCalled();
      expect(f.queued.flat().map((e) => [e.pathname, e.crawl!.verified])).toEqual([
        ["/v6-dotted", true],
        ["/v6-hex", true],
      ]);
    } finally { spy.mockRestore(); }
  } finally { f.db.close(); }
});
