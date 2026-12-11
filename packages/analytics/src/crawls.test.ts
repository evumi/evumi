import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BotReceipt, CrawlPurpose } from "@evumi/shared";
import { AnalyticsStore } from "./index";
import { validateMutations } from "./native-mutations";

const now = Date.now();
const q = { teamId: "team", siteId: "site", timezone: "UTC", start: now - 3 * 3600000, end: now + 1000 };
let sequence = 0;
const crawl = (bot: string, operator: string, purpose: CrawlPurpose, pathname: string, status: number, verified: boolean, ago = 60000): BotReceipt => ({
  id: `crawl-${++sequence}`, teamId: q.teamId, siteId: q.siteId, receivedAt: now - ago, name: "crawl", hostname: "example.test", pathname, bot,
  category: "ai_crawler", detector: "plausible", crawl: { status, bytes: null, operator, purpose, verified },
});

test("crawl records aggregate by operator, page and status, replay safely, and stay out of human and diagnostic reports", async () => {
  const dir = mkdtempSync(join(tmpdir(), "evumi-crawl-db-"));
  const db = await AnalyticsStore.open(dir, { maxAttached: 1 });
  try {
    const diagnostic: BotReceipt = { ...crawl("GPTBot", "OpenAI", "training", "/tracker", 200, false), id: "diag-1", name: "pageview", crawl: undefined };
    const events = [
      crawl("GPTBot", "OpenAI", "training", "/pricing", 200, true),
      crawl("GPTBot", "OpenAI", "training", "/pricing", 200, false),
      crawl("OAI-SearchBot", "OpenAI", "search", "/pricing", 404, true, 2 * 3600000),
      crawl("ClaudeBot", "Anthropic", "training", "/docs", 301, false),
      diagnostic,
    ];
    const batch = { id: crypto.randomUUID(), teamId: q.teamId, events };
    await db.ingestBots(batch);
    await db.ingestBots(batch);
    const report = await db.crawls(q);
    expect(report).toMatchObject({ requests: 4, verified: 2, interval: "hour" });
    expect(report.bots).toEqual([
      { bot: "GPTBot", operator: "OpenAI", purpose: "training", requests: 2, verified: 1 },
      { bot: "ClaudeBot", operator: "Anthropic", purpose: "training", requests: 1, verified: 0 },
      { bot: "OAI-SearchBot", operator: "OpenAI", purpose: "search", requests: 1, verified: 1 },
    ]);
    expect(report.pages[0]).toMatchObject({ pathname: "/pricing", requests: 3, bots: 2 });
    expect(report.statuses).toEqual([{ status: 200, requests: 2 }, { status: 301, requests: 1 }, { status: 404, requests: 1 }]);
    expect(report.series.reduce((sum, row) => sum + row.requests, 0)).toBe(4);
    expect(new Set(report.series.map((row) => row.operator))).toEqual(new Set(["OpenAI", "Anthropic"]));
    // Human metrics never see them, and the tracker diagnostics keep only their own row.
    expect((await db.overview(q)).events).toBe(0);
    expect((await db.overview(q)).visits).toBe(0);
    const diagnostics = await db.bots(q);
    expect(diagnostics.events).toBe(1);
    expect(diagnostics.rows.map((row) => row.pathname)).toEqual(["/tracker"]);
    // Another site in the team has none, and day buckets are used for longer ranges.
    expect((await db.crawls({ ...q, siteId: "other" })).requests).toBe(0);
    expect((await db.crawls({ ...q, start: now - 10 * 86400000 })).interval).toBe("day");
    // Ranges older than the 30-day retention window return empty counts instead of throwing 400.
    expect(await db.crawls({ ...q, start: now - 60 * 86400000, end: now - 31 * 86400000 })).toEqual({
      requests: 0, verified: 0, interval: "day", series: [], bots: [], pages: [], statuses: [],
    });
    await expect(db.crawls({ ...q, filters: [{ dimension: "country", operator: "is", values: ["US"] }] })).rejects.toThrow("no filters");
  } finally {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a malformed crawl record rejects the whole batch", async () => {
  const dir = mkdtempSync(join(tmpdir(), "evumi-crawl-db-"));
  const db = await AnalyticsStore.open(dir, { maxAttached: 1 });
  try {
    const bad = { ...crawl("GPTBot", "OpenAI", "training", "/x", 200, true), crawl: { status: 200, bytes: null, operator: "OpenAI", purpose: "spying" as CrawlPurpose, verified: true } };
    await expect(db.ingestBots({ id: crypto.randomUUID(), teamId: q.teamId, events: [bad] })).rejects.toThrow("Invalid bot batch");
  } finally {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("native migration frames carry crawl facts and still accept frames from earlier releases", () => {
  const row = { id: "a", site_id: "s", received_at: 1, name: "crawl", hostname: "h", pathname: "/", bot: "GPTBot", category: "ai_crawler" };
  expect(() => validateMutations([{ kind: "bots", cutoff: 0, rows: [row], detectors: [], crawls: [{ id: "a", status: 200, bytes: null, purpose: "training", operator: "OpenAI", verified: true }] }])).not.toThrow();
  expect(() => validateMutations([{ kind: "bots", cutoff: 0, rows: [row], detectors: [] }])).not.toThrow();
  expect(() => validateMutations([{ kind: "bots", cutoff: 0, rows: [row], detectors: [], crawls: [{ id: "a", status: 200 }] }])).toThrow();
});
