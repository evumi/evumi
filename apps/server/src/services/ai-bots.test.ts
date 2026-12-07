import { expect, test } from "bun:test";
import { ControlDatabase } from "@evumi/db";
import { HttpError } from "@evumi/shared";
import aiBots from "../data/ai-bots.json";
import { aiBot, classifyAgent, isKnownBot, plausibleBot } from "./bot-rules";
import { ReportService } from "./reports";
import { createAgentClassifier } from "./ua-classifier";

const newlyCoveredAiCrawlers: Array<[string, string]> = [
	[
		"OAI-SearchBot",
		"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36; compatible; OAI-SearchBot/1.0; +https://openai.com/searchbot",
	],
	[
		"Claude-Web",
		"Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-Web/1.0; +claudebot@anthropic.com)",
	],
	[
		"Claude-User",
		"Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-User/1.0; +Claude-User@anthropic.com)",
	],
	[
		"Claude-SearchBot",
		"Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-SearchBot/1.0; +searchbot@anthropic.com)",
	],
	[
		"Perplexity-User",
		"Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Perplexity-User/1.0; +https://perplexity.ai/perplexity-user)",
	],
	[
		"Meta-ExternalAgent",
		"meta-externalagent/1.1 (+https://developers.facebook.com/docs/sharing/webmasters/crawler)",
	],
	[
		"Meta-ExternalFetcher",
		"meta-externalfetcher/1.1 (+https://developers.facebook.com/docs/sharing/webmasters/crawler)",
	],
	[
		"DeepSeekBot",
		"Mozilla/5.0 (compatible; DeepSeekBot/1.0; +https://www.deepseek.com)",
	],
	[
		"MistralAI-User",
		"Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; MistralAI-User/1.0; +https://mistral.ai/mistralai-user-agent)",
	],
	[
		"DuckAssistBot",
		"DuckAssistBot/1.0; (+http://duckduckgo.com/duckassistbot.html)",
	],
	[
		"AI2Bot",
		"Mozilla/5.0 (compatible; AI2Bot/1.0; +https://allenai.org/crawler)",
	],
	[
		"AI2Bot",
		"Mozilla/5.0 (compatible; AI2Bot-Dolma/1.0; +https://allenai.org/crawler)",
	],
	[
		"Diffbot",
		"Mozilla/5.0 (Windows; U; Windows NT 5.1; en-US; rv:1.9.1.2) Gecko/20090729 Firefox/3.5.2 (.NET CLR 3.5.30729; Diffbot/0.1; +http://www.diffbot.com)",
	],
	[
		"Timpibot",
		"Timpibot/0.8 (+http://www.timpi.io)",
	],
	[
		"cohere-training-data-crawler",
		"Mozilla/5.0 (compatible; cohere-training-data-crawler; +https://cohere.com)",
	],
	[
		"PetalBot",
		"Mozilla/5.0 (Linux; Android 7.0;) AppleWebKit/537.36 (KHTML, like Gecko) Mobile Safari/537.36 (compatible; PetalBot;+https://webmaster.petalsearch.com/site/petalbot)",
	],
	[
		"PanguBot",
		"Mozilla/5.0 (compatible; PanguBot/1.0; +https://www.huaweicloud.com)",
	],
	[
		"YouBot",
		"Mozilla/5.0 (compatible; YouBot/1.0; +https://about.you.com/youbot/)",
	],
	[
		"Kangaroo Bot",
		"Mozilla/5.0 (compatible; Kangaroo Bot/1.0; +https://kangaroosearch.com)",
	],
	[
		"iaskspider",
		"iaskspider/2.0(+http://iask.com/help/help_index.html)",
	],
];

const reclassifiedAiCrawlers: Array<[string, string]> = [
	[
		"GPTBot",
		"Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; GPTBot/1.2; +https://openai.com/gptbot",
	],
	[
		"ChatGPT-User",
		"Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ChatGPT-User/1.0; +https://openai.com/bot",
	],
	[
		"ClaudeBot",
		"Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ClaudeBot/1.0; +claudebot@anthropic.com)",
	],
	[
		"Anthropic AI",
		"Mozilla/5.0 (compatible; anthropic-ai/1.0; +http://www.anthropic.com/bot.html)",
	],
	[
		"PerplexityBot",
		"Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; PerplexityBot/1.0; +https://perplexity.ai/perplexitybot)",
	],
	[
		"Google-Extended",
		"Mozilla/5.0 (compatible; Google-Extended; +https://developers.google.com/search/docs/crawling-indexing/overview-google-crawlers)",
	],
	[
		"Applebot-Extended",
		"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/13.1.1 Safari/605.1.15 (Applebot-Extended/0.1; +http://www.apple.com/go/applebot)",
	],
	[
		"Bytespider",
		"Mozilla/5.0 (Linux; Android 5.0) AppleWebKit/537.36 (KHTML, like Gecko) Mobile Safari/537.36 (compatible; Bytespider; spider-feedback@bytedance.com)",
	],
	[
		"CCBot",
		"CCBot/2.0 (https://commoncrawl.org/faq/)",
	],
	[
		"Amazonbot",
		"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_10_1) AppleWebKit/600.2.5 (KHTML, like Gecko) Version/8.0.2 Safari/600.2.5 (Amazonbot/0.1; +https://developer.amazon.com/support/amazonbot)",
	],
	[
		"cohere-ai",
		"Mozilla/5.0 (compatible; cohere-ai)",
	],
	[
		"Omgili",
		"omgili/0.5 +http://omgili.com",
	],
	[
		"omgilibot",
		"omgilibot/0.4 +http://omgili.com",
	],
];

test("all newly added and reclassified AI crawlers classify cleanly as ai_crawler", () => {
	for (const [expectedName, ua] of [
		...newlyCoveredAiCrawlers,
		...reclassifiedAiCrawlers,
	]) {
		expect(isKnownBot(ua), ua).toBe(true);
		expect(aiBot(ua), ua).toEqual({ name: expectedName, category: "AI Crawler" });
		expect(plausibleBot(ua), ua).toEqual({
			name: expectedName,
			category: "AI Crawler",
		});
		const decision = classifyAgent(ua);
		expect(decision.bot, ua).toBe(true);
		expect(decision.label, ua).toEqual({
			bot: expectedName,
			category: "ai_crawler",
		});
		expect(decision.detector, ua).toMatch(/^(?:both|plausible)$/);
	}
});

test("normal browsers, mobile WebViews (including ChatGPT app), and non-AI crawlers never false-positive as ai_crawler", () => {
	const humanUserAgents = [
		"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
		"Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
		"Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:132.0) Gecko/20100101 Firefox/132.0",
		"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0",
		// ChatGPT iOS/Android in-app browser must NOT be classified as ChatGPT-User bot
		"Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 ChatGPT/1.2025.001",
		"Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36 ChatGPT/1.2025.001",
		// Other human mobile apps & DuckDuckGo browser
		"Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Claude/1.0",
		"Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1 DuckDuckGo/7",
		"Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.50",
		"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Electron/34.0.0 Safari/537.36",
		"Mozilla/5.0 YouTube/19.40",
		"",
	];

	for (const ua of humanUserAgents) {
		expect(aiBot(ua), ua).toBeNull();
		const decision = classifyAgent(ua);
		expect(decision.bot, ua).toBe(false);
		expect(decision.label?.category, ua).not.toBe("ai_crawler");
	}

	// Token-boundary negatives: substrings embedded inside larger tokens must not trigger AI crawler rules
	for (const ua of [
		"Mozilla/5.0 MyGPTBotClient/1.0",
		"Mozilla/5.0 NotClaudeBot/1.0",
		"Mozilla/5.0 ACCBot/1.0",
		"Mozilla/5.0 ChatGPT-UserAgent/1.0",
	]) {
		expect(aiBot(ua), ua).toBeNull();
		expect(classifyAgent(ua).label?.category, ua).not.toBe("ai_crawler");
	}

	// Non-AI search crawlers remain "crawler" (including plain Applebot without -Extended)
	const searchCrawlers = [
		"Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
		"Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)",
		"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/13.1.1 Safari/605.1.15 (Applebot/0.1; +http://www.apple.com/go/applebot)",
		"Mozilla/5.0 (compatible; Baiduspider/2.0; +http://www.baidu.com/search/spider.html)",
	];
	for (const ua of searchCrawlers) {
		expect(aiBot(ua), ua).toBeNull();
		const decision = classifyAgent(ua);
		expect(decision.bot, ua).toBe(true);
		expect(decision.label?.category, ua).toBe("crawler");
	}

	// Social preview bots remain "preview" and headless browsers remain "automation"
	expect(classifyAgent("facebookexternalhit/1.1").label?.category).toBe("preview");
	expect(classifyAgent("Twitterbot/1.0").label?.category).toBe("preview");
	expect(
		classifyAgent(
			"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/131.0.0.0 Safari/537.36",
		).label?.category,
	).toBe("automation");
});

test("ai-bots.json patterns are strictly linear-time with zero ReDoS risk", () => {
	for (const entry of aiBots.bots) {
		expect(entry.pattern).not.toMatch(/\.\*|\.\+|[\*\+]\??[\*\+]/);
	}
	const hostile = "Java ".repeat(2000) + "a".repeat(2000) + "Claude-".repeat(500);
	const started = performance.now();
	expect(aiBot(hostile)).toBeNull();
	expect(performance.now() - started).toBeLessThan(25);
});

test("isolated createAgentClassifier classifies modern AI crawlers as ai_crawler and preserves human WebViews", async () => {
	const classifier = createAgentClassifier();
	try {
		const [oai, claudeSearch, appleExtended, appleRegular, chatgptApp] =
			await Promise.all([
				classifier.classify(
					"Mozilla/5.0; compatible; OAI-SearchBot/1.0; +https://openai.com/searchbot",
				),
				classifier.classify(
					"Mozilla/5.0 (compatible; Claude-SearchBot/1.0; +searchbot@anthropic.com)",
				),
				classifier.classify(
					"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_5) AppleWebKit/605.1.15 (Applebot-Extended/0.1)",
				),
				classifier.classify(
					"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_5) AppleWebKit/605.1.15 (Applebot/0.1)",
				),
				classifier.classify(
					"Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 ChatGPT/1.2025.001",
				),
			]);
		expect(oai).toMatchObject({
			bot: true,
			status: "classified",
			label: { bot: "OAI-SearchBot", category: "ai_crawler" },
		});
		expect(claudeSearch).toMatchObject({
			bot: true,
			status: "classified",
			label: { bot: "Claude-SearchBot", category: "ai_crawler" },
		});
		expect(appleExtended).toMatchObject({
			bot: true,
			status: "classified",
			label: { bot: "Applebot-Extended", category: "ai_crawler" },
		});
		expect(appleRegular).toMatchObject({
			bot: true,
			status: "classified",
			label: { bot: "Applebot", category: "crawler" },
		});
		expect(chatgptApp).toMatchObject({
			bot: false,
			status: "classified",
			label: null,
		});
	} finally {
		classifier.close();
	}
}, 15_000);

test("ReportService.bots validates optional category against BOT_CATEGORIES and forwards it to analytics", async () => {
	const db = new ControlDatabase(":memory:");
	try {
		db.sqlite
			.query(
				"INSERT INTO user(id,name,email,email_verified,created_at,updated_at) VALUES ('u','U','u@test.invalid',1,0,0)",
			)
			.run();
		const team = db.createTeam("u", "Bots Team");
		const site = db.createSite("u", team.id, "bots.test", "UTC");
		const calls: Record<string, unknown>[] = [];
		const reports = new ReportService(db, async (path, payload) => {
			expect(path).toBe("/bots");
			calls.push(payload as Record<string, unknown>);
			return { total: 0, events: 0, counted: 0, hasMore: false, rows: [] };
		});
		const range = { start: Date.UTC(2026, 4, 1), end: Date.UTC(2026, 4, 2) };

		// Valid category is forwarded
		await reports.bots({ kind: "user", userId: "u" }, site.id, {
			...range,
			category: "ai_crawler",
		});
		expect(calls[0]?.category).toBe("ai_crawler");

		// Omitted category stays undefined
		await reports.bots({ kind: "user", userId: "u" }, site.id, range);
		expect("category" in calls[1]!).toBe(false);

		// Invalid category strings/types rejected with 400
		for (const bad of ["invalid_cat", "", "all", 123, null]) {
			expect(() =>
				reports.bots({ kind: "user", userId: "u" }, site.id, {
					...range,
					category: bad,
				}),
			).toThrow(HttpError);
		}
	} finally {
		db.close();
	}
});
