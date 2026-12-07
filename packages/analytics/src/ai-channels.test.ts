import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Receipt } from "@evumi/shared";
import { AnalyticsStore } from "./index";
import { channelFallbackSQL } from "./report-sql";

const dirs: string[] = [];
const stores: AnalyticsStore[] = [];

afterEach(async () => {
	for (const store of stores.splice(0)) await store.close();
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const teamId = "ai-channel-team";
const siteId = "ai-channel-site";
const start = Date.UTC(2026, 9, 1);
const end = Date.UTC(2026, 9, 2);
const reportReq = { teamId, siteId, timezone: "UTC", start, end };
const statsScope = { teamId, siteId, timezone: "UTC" };

async function openStore() {
	const dir = mkdtempSync(join(tmpdir(), "evumi-ai-channels-"));
	dirs.push(dir);
	const db = await AnalyticsStore.open(dir);
	stores.push(db);
	return db;
}

function receipt(
	index: number,
	source: string,
	utmMedium = "",
	extra: Partial<Receipt> = {},
): Receipt {
	const visitor = `v-${index}`;
	return {
		id: crypto.randomUUID(),
		sequence: String(index + 1),
		receivedAt: start + index * 1000,
		siteId,
		teamId,
		visitorId: visitor,
		previousVisitorId: `prev-${visitor}`,
		name: "pageview",
		hostname: "ai.test",
		pathname: `/p/${index}`,
		referrer: source ? `https://${source}/` : "",
		source,
		props: {},
		interactive: true,
		scrollDepth: null,
		engagementTime: 0,
		trackerVersion: 1,
		utmSource: "",
		utmMedium,
		utmCampaign: "",
		utmContent: "",
		utmTerm: "",
		browser: "Chrome",
		os: "macOS",
		device: "Desktop",
		country: "US",
		revenue: null,
		...extra,
	};
}

test("channelFallbackSQL classifies AI Assistants, expanded Organic Search, expanded Organic Social, Paid precedence, Direct, and Referral in DuckDB", async () => {
	const db = await openStore();

	const aiSources = [
		"chatgpt.com",
		"chat.openai.com",
		"openai.com",
		"claude.ai",
		"perplexity.ai",
		"gemini.google.com",
		"bard.google.com",
		"copilot.microsoft.com",
		"deepseek.com",
		"chat.deepseek.com",
		"doubao.com",
		"kimi.moonshot.cn",
		"kimi.ai",
		"yuanbao.tencent.com",
		"yiyan.baidu.com",
		"tongyi.aliyun.com",
		"qianwen.aliyun.com",
		"poe.com",
		"grok.com",
		"x.ai",
		"chat.mistral.ai",
		"mistral.ai",
		"you.com",
		"phind.com",
		"meta.ai",
		// Display names and case / www normalization
		"ChatGPT",
		"Claude",
		"Perplexity",
		"Gemini",
		"DeepSeek",
		"Doubao",
		"豆包",
		"Copilot",
		"Grok",
		"WWW.ChatGPT.COM",
		"CLAUDE.AI",
	];

	const searchSources = [
		"google.com",
		"Google",
		"google.co.jp",
		"bing.com",
		"bing.cn",
		"duckduckgo.com",
		"baidu.com",
		"yahoo.com",
		"yandex.ru",
		"yandex.com",
		"search.brave.com",
		"brave.com",
		"ecosia.org",
		"qwant.com",
		"sogou.com",
		"so.com",
		"naver.com",
		"daum.net",
		"seznam.cz",
		"startpage.com",
		"kagi.com",
		"www.kagi.com",
	];

	const socialSources = [
		"facebook.com",
		"instagram.com",
		"twitter.com",
		"x.com",
		"linkedin.com",
		"t.co",
		"reddit.com",
		"youtube.com",
		"youtu.be",
		"tiktok.com",
		"threads.net",
		"bsky.app",
		"mastodon.social",
		"pinterest.com",
		"xiaohongshu.com",
		"weibo.com",
		"zhihu.com",
		"bilibili.com",
		"douyin.com",
		"news.ycombinator.com",
		"v2ex.com",
		"t.me",
		"telegram.org",
		"discord.com",
		"wechat",
		"weixin.qq.com",
	];

	const referralSources = [
		"example.org",
		"notchatgpt.com",
		"chatgpt.com.evil.test",
		"also.com",
		"docs.google.com",
	];

	const cases: Array<{ source: string; utmMedium?: string; expected: string }> = [
		...aiSources.map((source) => ({ source, expected: "AI Assistants" })),
		...searchSources.map((source) => ({ source, expected: "Organic Search" })),
		...socialSources.map((source) => ({ source, expected: "Organic Social" })),
		...referralSources.map((source) => ({ source, expected: "Referral" })),
		// Direct
		{ source: "", expected: "Direct" },
		// Paid / Email / Display precedence over AI, Search, and Social sources
		{ source: "chatgpt.com", utmMedium: "cpc", expected: "Paid Search" },
		{ source: "google.com", utmMedium: "paid-search", expected: "Paid Search" },
		{ source: "reddit.com", utmMedium: "paid-social", expected: "Paid Social" },
		{ source: "perplexity.ai", utmMedium: "newsletter", expected: "Email" },
		{ source: "youtube.com", utmMedium: "banner", expected: "Display" },
	];

	await db.ingest({
		id: "ai-channels-batch",
		teamId,
		events: cases.map((c, i) => receipt(i, c.source, c.utmMedium ?? "")),
	});

	// Verify exact per-source channel mapping through StatsQueryEngine (visit:channel + visit:source + visit:utm_medium)
	const stats = await db.statsQuery(statsScope, {
		site_id: "ai.test",
		date_range: ["2026-10-01", "2026-10-01"],
		metrics: ["visitors"],
		dimensions: ["visit:source", "visit:utm_medium", "visit:channel"],
		pagination: { limit: 200, offset: 0 },
	});

	const resolved = new Map<string, string>();
	for (const row of stats.results) {
		const [source, utmMedium, channel] = row.dimensions as [string, string, string];
		resolved.set(`${source}|${utmMedium}`, channel);
	}

	for (const c of cases) {
		const statsSource = c.source === "" ? "Direct / None" : c.source;
		expect(
			resolved.get(`${statsSource}|${c.utmMedium ?? ""}`),
			`source=${c.source} utm_medium=${c.utmMedium ?? ""}`,
		).toBe(c.expected);
	}

	// Verify totals through report-sql.ts breakdown("channel")
	const breakdown = await db.breakdown(reportReq, "channel", 20);
	const byChannel = Object.fromEntries(
		breakdown.rows.map((r) => [r.name, r.visitors]),
	);
	expect(byChannel).toEqual({
		"AI Assistants": aiSources.length,
		"Organic Search": searchSources.length,
		"Organic Social": socialSources.length,
		Referral: referralSources.length,
		"Paid Search": 2,
		"Paid Social": 1,
		Email: 1,
		Display: 1,
		Direct: 1,
	});

	// Verify filtering by AI Assistants works in both breakdown and Stats v2
	const aiOnlySources = await db.breakdown(
		{
			...reportReq,
			filters: [
				{ dimension: "channel", operator: "is", values: ["AI Assistants"] },
			],
		},
		"source",
		100,
	);
	expect(aiOnlySources.rows.map((r) => r.name).sort()).toEqual(
		[...aiSources].sort(),
	);
	expect(aiOnlySources.rows.some((r) => r.name === "kagi.com")).toBe(false);

	const statsAiFilter = await db.statsQuery(statsScope, {
		site_id: "ai.test",
		date_range: ["2026-10-01", "2026-10-01"],
		metrics: ["visitors"],
		filters: [["is", "visit:channel", ["AI Assistants"]]],
	});
	expect(statsAiFilter.results[0]?.metrics).toEqual([aiSources.length]);
});

test("channelFallbackSQL alias replacement only rewrites column references, never domain literals", () => {
	const rewritten = channelFallbackSQL.replaceAll(/\be\./g, "sm.entry_");
	expect(rewritten).toContain("sm.entry_utm_medium");
	expect(rewritten).toContain("sm.entry_source");
	// Every single-quoted SQL string literal must stay identical after alias rewriting.
	const origLiterals = channelFallbackSQL.match(/'(?:''|[^'])*'/g) ?? [];
	const rewrittenLiterals = rewritten.match(/'(?:''|[^'])*'/g) ?? [];
	expect(rewrittenLiterals).toEqual(origLiterals);
	expect(rewrittenLiterals.some((lit) => lit.includes("sm.entry_"))).toBe(false);
	// kagi.com appears strictly once (in Organic Search, never duplicated in AI Assistants)
	expect(channelFallbackSQL.match(/'kagi\.com'/g)).toHaveLength(1);
});
