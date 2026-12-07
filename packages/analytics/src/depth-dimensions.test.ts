import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AnalyticsStore } from "./index";
import {
	breakdownCard,
	canFilterDimension,
	defaultPublicSettings,
	dimensionSection,
	type Receipt,
	type ReportRequest,
	type Site,
} from "@evumi/shared";

const stores: AnalyticsStore[] = [];
const dirs: string[] = [];

afterEach(async () => {
	for (const store of stores.splice(0)) await store.close();
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const start = Date.UTC(2026, 9, 1);
const at = start + 86_400_000;
const q: ReportRequest = {
	teamId: "depth-team",
	siteId: "depth-site",
	timezone: "UTC",
	start,
	end: at + 86_400_000,
};

async function openStore() {
	const dir = mkdtempSync(join(tmpdir(), "evumi-depth-"));
	dirs.push(dir);
	const store = await AnalyticsStore.open(join(dir, "db"));
	stores.push(store);
	return { store, dir };
}

function receipt(
	visitor: string,
	second: number,
	overrides: Partial<Receipt> = {},
): Receipt {
	return {
		id: crypto.randomUUID(),
		sequence: String(second + 1),
		receivedAt: at + second * 1000,
		teamId: q.teamId,
		siteId: q.siteId,
		visitorId: visitor,
		previousVisitorId: "prev-" + visitor,
		name: "pageview",
		hostname: "app.example.com",
		pathname: "/home",
		props: {},
		interactive: true,
		referrer: "",
		source: "",
		utmSource: "",
		utmMedium: "",
		utmCampaign: "",
		utmContent: "",
		utmTerm: "",
		browser: "Chrome",
		browserVersion: "141.0",
		os: "macOS",
		osVersion: "15.1",
		device: "Desktop",
		country: "US",
		scrollDepth: null,
		engagementTime: 0,
		revenue: null,
		trackerVersion: 1,
		...overrides,
	};
}

test("referrer, browser_version, os_version, and hostname breakdowns query real DuckDB accurately", async () => {
	const { store } = await openStore();
	await store.ingest({
		id: "depth-dims",
		teamId: q.teamId,
		events: [
			// v1: https://www.github.com/evumi/evumi, Chrome 141.0, macOS 15.1, app.example.com
			receipt("v1", 0, {
				referrer: "https://www.github.com/evumi/evumi",
				source: "GitHub",
				browser: "Chrome",
				browserVersion: "141.0",
				os: "macOS",
				osVersion: "15.1",
				hostname: "app.example.com",
			}),
			receipt("v1", 30, {
				pathname: "/docs",
				referrer: "https://www.github.com/evumi/evumi",
				source: "GitHub",
				browser: "Chrome",
				browserVersion: "141.0",
				os: "macOS",
				osVersion: "15.1",
				hostname: "docs.example.com",
			}),
			// v2: http://news.ycombinator.com/item?id=1, Chrome (no version), Windows 11, app.example.com
			receipt("v2", 0, {
				referrer: "http://news.ycombinator.com/item?id=1",
				source: "Hacker News",
				browser: "Chrome",
				browserVersion: "",
				os: "Windows",
				osVersion: "11",
				hostname: "app.example.com",
			}),
			// v3: https://wwwXexample.org/post (must NOT strip wwwX!), empty browser/os
			receipt("v3", 0, {
				referrer: "https://wwwXexample.org/post",
				source: "wwwXexample.org",
				browser: "",
				browserVersion: "9.9",
				os: "",
				osVersion: "2.0",
				hostname: "docs.example.com",
			}),
			// v4: direct (empty referrer), Safari 18.0, iOS (no version)
			receipt("v4", 0, {
				referrer: "",
				source: "",
				browser: "Safari",
				browserVersion: "18.0",
				os: "iOS",
				osVersion: "",
				hostname: "app.example.com",
			}),
		],
	});

	const referrers = await store.breakdown(q, "referrer", 20);
	expect(referrers.rows.map((r) => [r.name, r.visitors])).toEqual([
		["", 1],
		["github.com/evumi/evumi", 1],
		["news.ycombinator.com/item?id=1", 1],
		["wwwXexample.org/post", 1],
	]);
	// Verify referrer filtering works with stripped value
	const filteredRef = await store.breakdown(
		{
			...q,
			filters: [
				{
					dimension: "referrer",
					operator: "is",
					values: ["github.com/evumi/evumi"],
				},
			],
		},
		"referrer",
		20,
	);
	expect(filteredRef.rows).toMatchObject([
		{ name: "github.com/evumi/evumi", visitors: 1, bounceRate: 0, visitDuration: 30 },
	]);

	const browserVersions = await store.breakdown(q, "browser_version", 20);
	expect(browserVersions.rows.map((r) => [r.name, r.visitors])).toEqual([
		["", 1],
		["Chrome", 1],
		["Chrome 141.0", 1],
		["Safari 18.0", 1],
	]);
	const filteredBv = await store.breakdown(
		{
			...q,
			filters: [
				{
					dimension: "browser_version",
					operator: "is",
					values: ["Chrome 141.0"],
				},
			],
		},
		"browser_version",
		20,
	);
	expect(filteredBv.rows).toMatchObject([
		{ name: "Chrome 141.0", visitors: 1, pageviews: 2 },
	]);

	const osVersions = await store.breakdown(q, "os_version", 20);
	expect(osVersions.rows.map((r) => [r.name, r.visitors])).toEqual([
		["", 1],
		["Windows 11", 1],
		["iOS", 1],
		["macOS 15.1", 1],
	]);

	const hostnames = await store.breakdown(q, "hostname", 20);
	expect(hostnames.rows.map((r) => [r.name, r.visitors])).toEqual([
		["app.example.com", 3],
		["docs.example.com", 2],
	]);

	// Verify route & public-sharing mapping
	expect(breakdownCard("referrer").path).toBe("/reports/referrers");
	expect(breakdownCard("browser_version").path).toBe("/reports/browser-versions");
	expect(breakdownCard("os_version").path).toBe("/reports/os-versions");
	expect(dimensionSection("referrer")).toBe("sources");
	expect(dimensionSection("browser_version")).toBe("devices");
	expect(dimensionSection("os_version")).toBe("devices");
	const hiddenHostSite = {
		id: "s",
		publicAccess: true,
		publicSettings: { ...defaultPublicSettings(), hideName: true },
	} as Site;
	expect(canFilterDimension(hiddenHostSite, "hostname")).toBe(false);
	expect(canFilterDimension(hiddenHostSite, "referrer")).toBe(true);
	expect(canFilterDimension(hiddenHostSite, "browser_version")).toBe(true);
	expect(canFilterDimension(hiddenHostSite, "os_version")).toBe(true);
});

test("page breakdown computes scrollDepth and timeOnPage without breaking imported history or non-page dimensions", async () => {
	const { store, dir } = await openStore();

	// Stage imported history with an imported-only page (/legacy) and an overlapping page (/guide)
	const filename = "imported_pages_20261001_20261001.csv";
	const csvPath = join(dir, filename);
	writeFileSync(
		csvPath,
		"date,hostname,page,visitors,pageviews,visits\n2026-10-01,app.example.com,/legacy,10,15,12\n2026-10-01,app.example.com,/guide,4,6,5\n",
	);
	await store.stageImport(
		{
			id: "pages-hist",
			teamId: q.teamId,
			siteId: q.siteId,
			source: "plausible-csv",
			timezone: "UTC",
		},
		[{ filename, path: csvPath }],
	);
	await store.publishImport(q.teamId, q.siteId, "pages-hist");

	await store.ingest({
		id: "page-engagement",
		teamId: q.teamId,
		events: [
			// Session 1 on /guide: two engagement events -> max scroll = 80, total time = 12s
			receipt("s1", 0, { pathname: "/guide" }),
			receipt("s1", 5, {
				name: "engagement",
				pathname: "/guide",
				interactive: false,
				scrollDepth: 40,
				engagementTime: 5000,
			}),
			receipt("s1", 12, {
				name: "engagement",
				pathname: "/guide",
				interactive: false,
				scrollDepth: 80,
				engagementTime: 7000,
			}),
			// Session 2 on /guide: one engagement -> max scroll = 60, total time = 6s
			// Average across 2 engaged sessions: scrollDepth = round(70) = 70, timeOnPage = round(9) = 9
			receipt("s2", 0, { pathname: "/guide" }),
			receipt("s2", 6, {
				name: "engagement",
				pathname: "/guide",
				interactive: false,
				scrollDepth: 60,
				engagementTime: 6000,
			}),
			// Session 3 on /guide: pageview only (no engagement) -> does not dilute averages
			receipt("s3", 0, { pathname: "/guide" }),
			// /pricing: pageview only -> scrollDepth: null, timeOnPage: null
			receipt("s4", 0, { pathname: "/pricing" }),
			// /orphan: engagement only (no pageview) -> must not appear as a page row
			receipt("s5", 2, {
				name: "engagement",
				pathname: "/orphan",
				interactive: false,
				scrollDepth: 90,
				engagementTime: 9000,
			}),
		],
	});

	const pages = await store.breakdown(q, "page", 20);
	const byPath = new Map(pages.rows.map((r) => [r.name, r]));

	expect(byPath.has("/orphan")).toBe(false);
	expect(byPath.get("/legacy")).toMatchObject({
		name: "/legacy",
		visitors: 10,
		scrollDepth: null,
		timeOnPage: null,
	});
	expect(byPath.get("/guide")).toMatchObject({
		name: "/guide",
		visitors: 7, // 4 imported + 3 native
		scrollDepth: 70,
		timeOnPage: 9,
	});
	expect(byPath.get("/pricing")).toMatchObject({
		name: "/pricing",
		visitors: 1,
		scrollDepth: null,
		timeOnPage: null,
	});

	// Non-page dimensions should not include scrollDepth / timeOnPage fields
	const sources = await store.breakdown(q, "source", 20);
	expect(sources.rows.length).toBeGreaterThan(0);
	expect("scrollDepth" in sources.rows[0]!).toBe(false);
	expect("timeOnPage" in sources.rows[0]!).toBe(false);
});
