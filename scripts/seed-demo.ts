/** Opt-in local demo fixture. Writes only demo.evumi.test, never arbitrary domains. */
import { createHash } from "node:crypto";
import { ControlDatabase } from "@evumi/db";
import { IngestQueue } from "@evumi/queue";
import type { Receipt, IngestBatch, FunnelDefinition } from "@evumi/shared";

if (
  !process.argv.includes("--local-demo") ||
  !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(process.env.APP_URL || "")
)
  throw new Error("Pass --local-demo on a localhost installation");
const db = new ControlDatabase(
  process.env.SQLITE_PATH || "./data/control.sqlite",
);
const site = (db.resolveDomain("demo.evumi.test") || db.resolveDomain("demo.mizu.test"));
if (!site) throw new Error("Create the dedicated demo.evumi.test site first");
const owner = db.sqlite
  .query<
    { user_id: string },
    [string]
  >("SELECT user_id FROM memberships WHERE team_id=? AND role='owner' LIMIT 1")
  .get(site.teamId);
if (!owner) throw new Error("Demo team owner missing");
const now = Date.now(),
  day = 86400000,
  midnight = Math.floor(now / day) * day;
const dataset = "evumi-demo-v1-" + new Date(midnight).toISOString().slice(0, 10);
const id = (key: string) =>
  createHash("sha256").update(`${site.id}:${dataset}:${key}`).digest("hex");
let seed = 42851;
function random() {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return seed / 4294967296;
}
const pick = <T>(values: T[]) => values[Math.floor(random() * values.length)]!;
const locations = [
  ["US", "US-CA", "San Francisco"],
  ["US", "US-NY", "New York"],
  ["US", "US-TX", "Austin"],
  ["GB", "GB-ENG", "London"],
  ["DE", "DE-BE", "Berlin"],
  ["FR", "FR-IDF", "Paris"],
  ["CN", "CN-SH", "Shanghai"],
  ["CN", "CN-BJ", "Beijing"],
  ["JP", "JP-13", "Tokyo"],
  ["SG", "SG-01", "Singapore"],
  ["CA", "CA-ON", "Toronto"],
  ["AU", "AU-NSW", "Sydney"],
  ["IN", "IN-KA", "Bengaluru"],
  ["BR", "BR-SP", "São Paulo"],
  ["NL", "NL-NH", "Amsterdam"],
  ["KR", "KR-11", "Seoul"],
  ["TW", "TW-TPE", "Taipei"],
  ["HK", "HK", "Hong Kong"],
  ["ES", "ES-MD", "Madrid"],
  ["SE", "SE-AB", "Stockholm"],
  ["IT", "IT-RM", "Rome"],
  ["ID", "ID-JK", "Jakarta"],
];
const sources = [
  "",
  "",
  "",
  "Google",
  "Google",
  "Google",
  "Bing",
  "GitHub",
  "ChatGPT",
  "DuckDuckGo",
  "Hacker News",
  "X",
  "Newsletter",
];
const pages = [
  "/",
  "/pricing",
  "/docs",
  "/docs/getting-started",
  "/blog",
  "/blog/privacy-first-analytics",
  "/blog/duckdb-for-analytics",
  "/integrations",
  "/compare/plausible",
  "/about",
  "/changelog",
  "/contact",
  "/features/funnels",
  "/features/realtime",
];
const events: Receipt[] = [];
for (let d = 89; d >= 0; d--) {
  const dayStart = midnight - d * day,
    dayEnd = Math.min(now - 60000, dayStart + day);
  if (dayEnd <= dayStart) continue;
  const weekday = new Date(dayStart).getUTCDay();
  const sessions = Math.round(
    ((120 + (89 - d) * 2.8) *
      (weekday === 0 || weekday === 6 ? 0.7 : 1) *
      (0.8 + random() * 0.4) *
      (dayEnd - dayStart)) /
      day,
  );
  for (let s = 0; s < sessions; s++) {
    const start =
      dayStart +
      Math.floor(random() * Math.max(1, dayEnd - dayStart - 1200000));
    const visitor = id(`visitor:${d}:${s}`),
      source = pick(sources),
      location = pick(locations);
    const mobile = random() < 0.37,
      browser = mobile
        ? pick(["Safari", "Chrome", "Chrome", "Samsung Internet"])
        : pick([
            "Chrome",
            "Chrome",
            "Chrome",
            "Safari",
            "Firefox",
            "Edge",
            "Brave",
          ]);
    const os = mobile
      ? browser === "Safari"
        ? "iOS"
        : "Android"
      : pick(["Windows", "Windows", "macOS", "Linux"]);
    const plan = pick(["free", "free", "starter", "pro", "business"]),
      entry = pick(["/", "/", "/", "/pricing", "/docs", ...pages]);
    const route: { name: string; page: string }[] = [
      { name: "pageview", page: entry },
    ];
    if (random() < 0.69) {
      for (let p = 0, n = 1 + Math.floor(random() * 4); p < n; p++)
        route.push({ name: "pageview", page: pick(pages) });
    }
    if (random() < 0.44) {
      route.push({ name: "pageview", page: "/pricing" });
      if (random() < 0.53) {
        route.push(
          { name: "Signup", page: "/register" },
          { name: "pageview", page: "/welcome" },
        );
        if (random() < 0.71) {
          route.push({ name: "Create project", page: "/onboarding" });
          if (random() < 0.46) {
            route.push({ name: "Purchase", page: "/checkout/success" });
          }
        }
      }
    }
    if (random() < 0.21) route.push({ name: "Download report", page: "/docs" });
    if (random() < 0.15)
      route.push({ name: "Outbound Link: Click", page: "/integrations" });
    for (const [i, step] of route.entries()) {
      const receivedAt = Math.min(
        dayEnd - 1,
        start + i * (18000 + Math.floor(random() * 35000)),
      );
      events.push({
        id: id(`event:${d}:${s}:${i}`),
        teamId: site.teamId,
        siteId: site.id,
        receivedAt,
        sequence: "0",
        visitorId: visitor,
        previousVisitorId: visitor,
        hostname: site.domain,
        pathname: step.page,
        name: step.name,
        props: {
          plan,
          language: pick(["en", "en", "en", "zh", "ja", "de"]),
          demo: "true",
          ...(step.name === "Purchase"
            ? { currency: "USD", amount: plan === "business" ? "99" : "29" }
            : {}),
        },
        interactive: true,
        referrer: source
          ? `https://${source.toLowerCase().replaceAll(" ", "")}.com/`
          : "",
        source,
        utmSource:
          source === "Newsletter"
            ? "newsletter"
            : source === "X"
              ? "twitter"
              : "",
        utmMedium:
          source === "Newsletter" ? "email" : source === "X" ? "social" : "",
        utmCampaign:
          source === "Newsletter"
            ? "October product update"
            : source === "X"
              ? "launch"
              : "",
        utmContent: "",
        utmTerm: "",
        trackerVersion: 32,
        scrollDepth: null,
        engagementTime: 0,
        revenue:
          step.name === "Purchase"
            ? { amount: plan === "business" ? "99" : "29", currency: "USD" }
            : null,
        browser,
        os,
        device: mobile ? "Mobile" : "Desktop",
        country: location[0]!,
        region: location[1]!,
        city: location[2]!,
      });
    }
  }
}
events.sort((a, b) => a.receivedAt - b.receivedAt || a.id.localeCompare(b.id));
const last = db.sqlite
  .query<
    { value: number },
    [number]
  >("UPDATE counters SET value=value+? WHERE name='ingress' RETURNING value")
  .get(events.length)!.value;
for (const [i, event] of events.entries())
  event.sequence = String(last - events.length + i + 1);
for (const [name, kind, value] of [
  ["注册", "event", "Signup"],
  ["创建项目", "event", "Create project"],
  ["购买订阅", "event", "Purchase"],
  ["下载报告", "event", "Download report"],
  ["访问价格页", "page", "/pricing"],
])
  db.sqlite
    .query("INSERT OR IGNORE INTO goals(id,site_id,name,kind,value,created_at) VALUES (?,?,?,?,?,?)")
    .run(id("goal:" + value), site.id, name!, kind!, value!, now);
const definitions: [string, FunnelDefinition][] = [
  [
    "注册与开通",
    {
      mode: "sequential",
      windowMinutes: 0,
      counting: "sessions",
      steps: [
        { name: "访问价格页", kind: "page", value: "/pricing", match: "exact" },
        ...["Signup", "Create project", "Purchase"].map((value, i) => ({
          name: ["注册账户", "创建项目", "购买订阅"][i]!,
          kind: "event" as const,
          value,
          match: "exact" as const,
        })),
      ],
    },
  ],
  [
    "内容到注册",
    {
      mode: "flexible",
      windowMinutes: 30,
      counting: "sessions",
      steps: [
        { name: "阅读博客", kind: "page", value: "/blog", match: "prefix" },
        { name: "了解价格", kind: "page", value: "/pricing", match: "exact" },
        { name: "完成注册", kind: "event", value: "Signup", match: "exact" },
      ],
    },
  ],
];
for (const [name, definition] of definitions)
  if (!db.funnels(owner.user_id, site.id).some((f) => f.name === name))
    db.saveFunnel(owner.user_id, site.id, { name, definition });
db.sqlite.exec(
  "CREATE TABLE IF NOT EXISTS demo_datasets (site_id TEXT PRIMARY KEY REFERENCES sites(id), dataset TEXT NOT NULL, event_count INTEGER NOT NULL, created_at INTEGER NOT NULL)",
);
db.sqlite
  .query(
    "INSERT INTO demo_datasets VALUES (?,?,?,?) ON CONFLICT(site_id) DO UPDATE SET dataset=excluded.dataset,event_count=excluded.event_count,created_at=excluded.created_at",
  )
  .run(site.id, dataset, events.length, now);
const queue = new IngestQueue(
  process.env.REDIS_URL || "redis://localhost:6379/0",
);
try {
  await queue.queue.waitUntilReady();
  let sent = 0;
  for (let at = 0; at < events.length; at += 64 * 16) {
    while (true) {
      const counts = await queue.health();
      if (
        (counts.wait || 0) + (counts.active || 0) + (counts.delayed || 0) <
        1400
      )
        break;
      await Bun.sleep(1000);
    }
    const batches: IngestBatch[] = [];
    for (
      let offset = at;
      offset < Math.min(events.length, at + 64 * 16);
      offset += 64
    )
      batches.push({
        id: id("batch:" + offset),
        teamId: site.teamId,
        events: events.slice(offset, offset + 64),
      });
    await queue.queue.addBulk(
      batches.map((data) => ({
        name: "events",
        data,
        opts: { jobId: data.id },
      })),
    );
    sent += batches.reduce((n, b) => n + b.events.length, 0);
    if (sent % 10240 === 0 || sent === events.length)
      console.log(
        JSON.stringify({ dataset, queued: sent, total: events.length }),
      );
  }
} finally {
  await queue.close();
  db.close();
}
