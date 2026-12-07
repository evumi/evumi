// Run by ua-classifier.test.ts in a separate process with an external deadline, so a
// regression that blocks the event loop fails that test instead of hanging the suite.
// Prints one JSON line. Never prints User-Agent strings.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ControlDatabase } from "@evumi/db";
import type { IngestQueue } from "@evumi/queue";
import type { BotReceipt, Receipt } from "@evumi/shared";
import { createApp } from "../src/server";
import { createAgentClassifier, type AgentClassifier } from "../src/services/ua-classifier";
import type { ServerConfig } from "../src/types";

let maxLag = 0, last = performance.now();
const monitor = setInterval(() => { const now = performance.now(); maxLag = Math.max(maxLag, now - last - 5); last = now; }, 5);
const timed = async <T>(work: Promise<T>) => { const start = performance.now(); const value = await work; return { value, ms: Math.round(performance.now() - start) }; };
const human = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
const hostile = "Java ".repeat(1600); // 8,000 characters; several seconds of backtracking in-process
const shortHostile = "Java ".repeat(204); // under the length cap; tens of milliseconds of backtracking
const result: Record<string, unknown> = {};

// 1. Classifier: the hard timeout kills the child and the next request still works.
const unbounded = createAgentClassifier({ maxLength: 10_000, timeoutMs: 200 });
await unbounded.classify(human);
result.killed = await timed(unbounded.classify(hostile));
result.afterKill = await Promise.all([
  "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
  "Sogou web spider/4.0(+http://www.sogou.com/docs/help/webmasters.htm#07)",
  human.replace("Chrome/", "HeadlessChrome/"),
  // An earlier Matomo client (a mobile app) wins over Headless Chrome.
  "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/120.0 Mobile Safari/537.36 MicroMessenger/8.0.47",
  "Mozilla/5.0 (Linux; Android 11; PDVM00) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/83.0 Mobile Safari/537.36 SogouMobileBrowser/6.5.0",
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.47(0x18002f2f) NetType/WIFI",
  "SomethingNobodyHasSeen/1.0",
  human,
  "",
].map((ua) => unbounded.classify(ua).then((r) => ({ bot: r.bot, detector: r.detector, name: r.label?.bot ?? null, status: r.status }))));
result.unboundedStats = unbounded.stats();
unbounded.close();

// 2. Default limits: over-long input is not run at all; a low timeout falls back.
const defaults = createAgentClassifier();
result.tooLong = await timed(defaults.classify(hostile));
defaults.close();
// Exercise the hostile input first. A normal warm-up request can itself exceed
// 5 ms on a busy runner and enable the length guard before the tested request.
// Child startup has its own wait budget; the actual classification still gets 5 ms.
const tight = createAgentClassifier({ timeoutMs: 5, maxWaitMs: 5000 });
result.tightTimeout = await timed(tight.classify(shortHostile));
tight.close();

// 3. Collector: hostile requests are answered quickly and counted, never as bots.
const dir = mkdtempSync(join(tmpdir(), "evumi-hostile-"));
const blocklist = join(dir, "bots.txt");
writeFileSync(blocklist, "198.51.100.0/24\n");
process.env.BOT_IP_BLOCKLIST_PATH = blocklist;
const db = new ControlDatabase(":memory:");
db.sqlite.query("INSERT INTO user(id,name,email,created_at,updated_at) VALUES ('u','U','u@example.test',0,0)").run();
const team = db.createTeam("u", "Team");
db.createSite("u", team.id, "hostile.test", "UTC");
const receipts: Receipt[] = [], diagnostics: BotReceipt[] = [];
const queue = { async health() {}, async enqueue(batch: Receipt[]) { receipts.push(...batch); } } as unknown as IngestQueue;
const bots = { async enqueue(batch: BotReceipt[]) { diagnostics.push(...batch); return true; } };
const inner = createAgentClassifier({ maxLength: 10_000 });
let classifyCalls = 0;
const classifier: AgentClassifier = { ...inner, classify: (ua) => { classifyCalls++; return inner.classify(ua); } };
const config = { appUrl: "http://localhost:8787", port: 8787, sqlitePath: ":memory:", redisUrl: "redis://localhost:6379", analyticsUrl: "http://127.0.0.1:9", analyticsPort: 9,
  dataDir: dir, importsDir: dir, authSecret: crypto.randomUUID() + crypto.randomUUID(), internalSecret: crypto.randomUUID(), trustProxy: false, allowSignup: false } satisfies ServerConfig;
const app = createApp({ config, db, queue, bots, classifier, getPeer: (r) => r.headers.get("x-test-peer") || "203.0.113.5" });
const post = (ua: string, domain = "hostile.test", peer?: string) => app.handle(new Request(config.appUrl + "/api/event", {
  method: "POST", headers: { "content-type": "text/plain", "user-agent": ua, ...(peer ? { "x-test-peer": peer } : {}) },
  body: JSON.stringify({ n: "pageview", d: domain, u: `https://${domain}/`, r: null }),
}));
// Unknown domains never reach the classifier.
await post(hostile, "unknown.test");
result.unknownDomainCalls = classifyCalls;
maxLag = 0;
const responses = await timed(Promise.all([post(hostile), post(shortHostile), post(human), post(shortHostile), post(human)]));
// Repeat floods of the same timed-out UA (HTTP Headers trims trailing whitespace) hit the
// per-hash timeout cache immediately without respawning the child or degrading unrelated UAs.
const restartsBeforeRepeat = inner.stats().restarts;
result.repeatHostile = await timed(inner.classify(hostile.trim()));
result.repeatHostileExtraRestarts = inner.stats().restarts - restartsBeforeRepeat;
const longGooglebot = "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html) " + "x".repeat(300);
result.unrelatedLongAfterTimeout = await inner.classify(longGooglebot);
result.overMax = (await inner.classify("x".repeat(10_001))).status;
result.collector = { ms: responses.ms, statuses: responses.value.map((r) => r.status), dropped: responses.value.map((r) => r.headers.get("x-plausible-dropped")) };
result.collectorLag = Math.round(maxLag);
// A blocklisted network is still recorded; a named bot is still dropped.
result.blocked = (await post(human, "hostile.test", "198.51.100.7")).headers.get("x-plausible-dropped");
result.googlebot = (await post("Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)")).headers.get("x-plausible-dropped");
result.receipts = receipts.length;
result.diagnostics = diagnostics.map((d) => [d.bot, d.detector]);
result.health = await (await app.handle(new Request(config.appUrl + "/health/ready"))).json();
result.leaked = JSON.stringify([receipts, diagnostics, result]).includes("Java Java");
inner.close();
db.close();
rmSync(dir, { recursive: true, force: true });
clearInterval(monitor);
result.maxLag = Math.round(maxLag);
console.log(JSON.stringify(result));
process.exit(0);
