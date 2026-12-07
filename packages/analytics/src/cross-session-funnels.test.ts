import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AnalyticsStore } from "./index";
import { funnelResult, type JourneyEvent } from "./funnels";
import {
	validFunnel,
	type FunnelDefinition,
	type Receipt,
	type ReportRequest,
} from "@evumi/shared";

const dirs: string[] = [];
const stores: AnalyticsStore[] = [];

afterEach(async () => {
	for (const s of stores.splice(0)) await s.close();
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const DAY = 86_400_000;
const q: ReportRequest = {
	teamId: "team",
	siteId: "site",
	timezone: "UTC",
	start: 1000,
	end: 1000 + 7 * DAY,
};

function makeDefinition(
	names: string[],
	overrides: Partial<FunnelDefinition> = {},
): FunnelDefinition {
	return validFunnel({
		steps: names.map((value) => ({
			name: value,
			kind: "event" as const,
			value,
			match: "exact" as const,
		})),
		mode: "sequential",
		windowMinutes: 0,
		counting: "visitors",
		crossSession: true,
		...overrides,
	});
}

function ev(
	id: string,
	visitor: string,
	session: string,
	time: number,
	name: string,
	extra: Partial<JourneyEvent> = {},
): JourneyEvent {
	return {
		id,
		visitor,
		session,
		time,
		sequence: String(time),
		name,
		page: "/",
		props: {},
		eligible: true,
		lastAt: time,
		...extra,
	};
}

test("validFunnel enforces visitor counting for crossSession and defaults to false", () => {
	const base = {
		mode: "sequential",
		windowMinutes: 0,
		counting: "visitors",
		steps: [
			{ name: "Start", kind: "event", value: "A", match: "exact" },
			{ name: "End", kind: "event", value: "B", match: "exact" },
		],
	};
	expect(validFunnel(base).crossSession).toBeUndefined();
	expect(validFunnel({ ...base, crossSession: true }).crossSession).toBe(true);
	expect(validFunnel({ ...base, crossSession: false }).crossSession).toBeUndefined();
	expect(() =>
		validFunnel({ ...base, counting: "sessions", crossSession: true }),
	).toThrow("Cross-session funnels require visitor counting");
	expect(() => validFunnel({ ...base, crossSession: "yes" })).toThrow(
		"Invalid funnel options",
	);
});

test("cross-session funnels track visitor progression across 2+ sessions even when input is session-ordered", () => {
	// Events intentionally ordered by session_id (s2 before s1) and interleaved across visitors,
	// mirroring fetchJourneys ORDER BY session_id, received_at, sequence, id.
	const events: JourneyEvent[] = [
		// Visitor v1 completes across 3 sessions over 2 days
		ev("e3", "v1", "s3", 1000 + 2 * DAY, "Purchase"),
		ev("e2", "v1", "s2", 1000 + DAY, "Signup"),
		ev("e1", "v1", "s1", 1000, "Landing"),
		// Visitor v2 enters in s4, completes step 2 in s5, drops before step 3
		ev("e5", "v2", "s5", 2000 + 3600_000, "Signup"),
		ev("e4", "v2", "s4", 2000, "Landing"),
		// Visitor v3 sees events out of order (Purchase before Landing) -> does not convert
		ev("e6", "v3", "s6", 3000, "Purchase"),
		ev("e7", "v3", "s7", 4000, "Landing"),
	];
	const def = makeDefinition(["Landing", "Signup", "Purchase"]);
	const res = funnelResult(events, def, q, 1000 + 10 * DAY);

	expect(res.steps.map((s) => s.count)).toEqual([3, 2, 1]);
	expect(res.steps[2]?.rate).toBeCloseTo(100 / 3, 5);
	expect(res.medianSeconds).toBe((2 * DAY) / 1000);
	expect(res.p90Seconds).toBe((2 * DAY) / 1000);

	// Single-session default (crossSession: false) must NOT cross sessions
	const single = funnelResult(
		events,
		makeDefinition(["Landing", "Signup", "Purchase"], { crossSession: false }),
		q,
		1000 + 10 * DAY,
	);
	expect(single.steps.map((s) => s.count)).toEqual([3, 0, 0]);
});

test("cross-session sorting compares numeric sequence strings accurately on tied timestamps", () => {
	const events: JourneyEvent[] = [
		// Sequence "10" comes AFTER sequence "2" numerically (even though "10" < "2" lexicographically)
		ev("b", "v1", "s2", 5000, "B", { sequence: "10" }),
		ev("a", "v1", "s1", 5000, "A", { sequence: "2" }),
	];
	const res = funnelResult(events, makeDefinition(["A", "B"]), q, 10_000_000);
	expect(res.steps.map((s) => s.count)).toEqual([1, 1]);
});

test("cross-session funnels respect windowMinutes expiration and later re-entry", () => {
	const def = makeDefinition(["A", "B"], { windowMinutes: 5 });
	const expired = [
		ev("1", "v1", "s1", 1000, "A"),
		ev("2", "v1", "s2", 1000 + 300_001, "B"),
	];
	expect(
		funnelResult(expired, def, q, 10_000_000).steps.map((s) => s.count),
	).toEqual([1, 0]);

	const withinWindow = [
		ev("1", "v1", "s1", 1000, "A"),
		ev("2", "v1", "s2", 1000 + 300_000, "B"),
	];
	expect(
		funnelResult(withinWindow, def, q, 10_000_000).steps.map((s) => s.count),
	).toEqual([1, 1]);

	// Re-entry in session 2 succeeds in session 3 after session 1 entry expired
	const reentered = [
		ev("1", "v1", "s1", 1000, "A"),
		ev("2", "v1", "s2", 500_000, "A"),
		ev("3", "v1", "s3", 600_000, "B"),
	];
	const res = funnelResult(reentered, def, q, 10_000_000);
	expect(res.steps.map((s) => s.count)).toEqual([1, 1]);
	expect(res.medianSeconds).toBe(100);
});

test("cross-session strict, sequential, and flexible modes preserve exact step semantics", () => {
	const withNoise: JourneyEvent[] = [
		ev("1", "v1", "s1", 1000, "A"),
		ev("2", "v1", "s1", 2000, "Noise"),
		ev("3", "v1", "s2", 5000, "B"),
		ev("4", "v1", "s3", 9000, "C"),
	];
	expect(
		funnelResult(
			withNoise,
			makeDefinition(["A", "B", "C"], { mode: "strict" }),
			q,
			10_000_000,
		).steps.map((s) => s.count),
	).toEqual([1, 0, 0]);
	expect(
		funnelResult(
			withNoise,
			makeDefinition(["A", "B", "C"], { mode: "sequential" }),
			q,
			10_000_000,
		).steps.map((s) => s.count),
	).toEqual([1, 1, 1]);

	// Consecutive non-engagement events across sessions satisfy strict mode
	const strictClean: JourneyEvent[] = [
		ev("1", "v1", "s1", 1000, "A"),
		ev("eng", "v1", "s1", 1500, "engagement", { scrollDepth: 60 }),
		ev("2", "v1", "s2", 5000, "B"),
		ev("3", "v1", "s3", 9000, "C"),
	];
	expect(
		funnelResult(
			strictClean,
			makeDefinition(["A", "B", "C"], { mode: "strict" }),
			q,
			10_000_000,
		).steps.map((s) => s.count),
	).toEqual([1, 1, 1]);

	// Flexible mode allows skipping intermediate steps across sessions
	const skipped: JourneyEvent[] = [
		ev("1", "v1", "s1", 1000, "A"),
		ev("2", "v1", "s2", 5000, "C"),
	];
	expect(
		funnelResult(
			skipped,
			makeDefinition(["A", "B", "C"], { mode: "flexible" }),
			q,
			10_000_000,
		).steps.map((s) => s.count),
	).toEqual([1, 0, 1]);
});

test("cross-session funnels compute revenue, RPV, eligible entry cohort, and pending sessions", () => {
	const def = makeDefinition(["Visit", "Purchase"]);
	const now = 1000 + 400_000;
	const events: JourneyEvent[] = [
		// v1 enters in s1, purchases in s2 with USD 40
		ev("1", "v1", "s1", 1000, "Visit", { lastAt: now - 10_000 }),
		ev("2", "v1", "s2", 1000 + 60_000, "Purchase", {
			eligible: false,
			revenueAmount: "40.00",
			revenueCurrency: "USD",
		}),
		// v2 enters in s3, does not purchase (still active -> pending)
		ev("3", "v2", "s3", 2000, "Visit", { lastAt: now - 5_000 }),
		// v3 entry is ineligible -> excluded
		ev("4", "v3", "s4", 3000, "Visit", { eligible: false }),
		ev("5", "v3", "s5", 4000, "Purchase", {
			revenueAmount: "99.00",
			revenueCurrency: "USD",
		}),
	];
	const res = funnelResult(
		events,
		def,
		{ ...q, reportingCurrency: "USD", exchangeRates: { USD: 1 } },
		now,
	);
	expect(res.steps.map((s) => s.count)).toEqual([2, 1]);
	expect(res.pendingSessions).toBe(2);
	expect(res.steps[1]?.revenue).toEqual([
		{ currency: "USD", total: 40, average: 40, conversions: 1 },
	]);
	expect(res.steps[1]?.revenuePerVisitor).toEqual([
		{ currency: "USD", value: 20 },
	]);
	expect(res.steps[1]?.reportingRevenuePerVisitor).toEqual({
		currency: "USD",
		value: 20,
	});
});

test("cross-session strict mode excludes visitors with an unreliable middle session instead of creating false adjacency", () => {
	const events: JourneyEvent[] = [
		// v1 has reliable s1 (A), unreliable CE timestamp-only s2 (X & Y), reliable s3 (B).
		// Dropping s2 alone would falsely make A -> B adjacent!
		ev("1", "v1", "s1", 1000, "A", { orderQuality: "received" }),
		ev("2", "v1", "s2", 2000, "X", { orderQuality: "timestamp-only" }),
		ev("3", "v1", "s2", 2000, "Y", { orderQuality: "timestamp-only" }),
		ev("4", "v1", "s3", 3000, "B", { orderQuality: "received" }),
		// v2 has reliable sessions only: A -> B strictly adjacent.
		ev("5", "v2", "s4", 1000, "A", { orderQuality: "received" }),
		ev("6", "v2", "s5", 2000, "B", { orderQuality: "received" }),
	];
	const res = funnelResult(
		events,
		makeDefinition(["A", "B"], { mode: "strict" }),
		q,
		10_000_000,
	);
	expect(res.steps.map((s) => s.count)).toEqual([1, 1]);
	expect(res.coverage).toEqual({
		totalSessions: 5,
		analyzedSessions: 2,
		excludedAmbiguousSessions: 3,
		timestampOnlySessions: 1,
	});
});

test("cross-session pendingSessions uses windowMinutes or q.end > now instead of only 30-minute session liveness", () => {
	const now = 1000 + 45 * 60_000; // 45 minutes after entry (> 30m session timeout, <= 60m funnel window)
	const ended45MinAgo = ev("1", "v1", "s1", 1000, "Start", {
		lastAt: 1000,
	});
	// 60m conversion window: still pending even though session ended >30m ago!
	const withinWindow = funnelResult(
		[ended45MinAgo],
		makeDefinition(["Start", "Finish"], { windowMinutes: 60 }),
		{ ...q, end: 1000 + 30 * 60_000 },
		now,
	);
	expect(withinWindow.pendingSessions).toBe(1);

	// 30m conversion window: expired after 45 minutes -> not pending.
	const expiredWindow = funnelResult(
		[ended45MinAgo],
		makeDefinition(["Start", "Finish"], { windowMinutes: 30 }),
		q,
		now,
	);
	expect(expiredWindow.pendingSessions).toBe(0);

	// windowMinutes = 0 with completed range (q.end <= now): not pending even if session is recent.
	const recentEntry = ev("2", "v2", "s2", now - 60_000, "Start", {
		lastAt: now - 10_000,
	});
	const completedRange = funnelResult(
		[recentEntry],
		makeDefinition(["Start", "Finish"], { windowMinutes: 0 }),
		{ ...q, end: now },
		now,
	);
	expect(completedRange.pendingSessions).toBe(0);

	// windowMinutes = 0 with active range (q.end > now): pending.
	const openRange = funnelResult(
		[recentEntry],
		makeDefinition(["Start", "Finish"], { windowMinutes: 0 }),
		{ ...q, end: now + 60_000 },
		now,
	);
	expect(openRange.pendingSessions).toBe(1);
});

test("funnelResult computes watermark linearly over 70,000 events without stack overflow", () => {
	const total = 70_000;
	const events: JourneyEvent[] = new Array(total);
	for (let i = 0; i < total; i++) {
		events[i] = ev(`e-${i}`, `v-${i}`, `s-${i}`, 1000 + i, "Landing");
	}
	const res = funnelResult(
		events,
		makeDefinition(["Landing", "Purchase"]),
		{ ...q, end: 1000 + total + 10 },
		1000 + total + 1000,
	);
	expect(res.steps.map((s) => s.count)).toEqual([total, 0]);
	expect(res.watermark).toBe(1000 + total - 1);
});

test("AnalyticsStore.funnel cross-session includes follow-up sessions under source filters and straddling q.end", async () => {
	const dir = mkdtempSync(join(tmpdir(), "evumi-cross-funnel-db-"));
	dirs.push(dir);
	const store = await AnalyticsStore.open(dir);
	stores.push(store);

	const start = Date.UTC(2026, 8, 1, 0, 0, 0);
	const end = Date.UTC(2026, 8, 2, 0, 0, 0);
	const makeReceipt = (
		visitorId: string,
		receivedAt: number,
		name: string,
		extra: Partial<Receipt> = {},
	): Receipt => ({
		id: crypto.randomUUID(),
		sequence: String(receivedAt),
		receivedAt,
		siteId: "site-cs",
		teamId: "team-cs",
		visitorId,
		previousVisitorId: visitorId,
		name,
		hostname: "app.test",
		pathname: name === "pageview" ? "/landing" : "/checkout",
		referrer: "",
		source: "Google",
		props: {},
		interactive: true,
		scrollDepth: null,
		engagementTime: 0,
		trackerVersion: 3,
		utmSource: "",
		utmMedium: "",
		utmCampaign: "",
		utmContent: "",
		utmTerm: "",
		browser: "Chrome",
		os: "macOS",
		device: "Desktop",
		country: "US",
		revenue: null,
		...extra,
	});

	await store.ingest({
		id: "cs-batch-1",
		teamId: "team-cs",
		events: [
			// v1: Session 1 via Google during [start, end), converts in Session 2 via Direct 45 minutes later (still in range, separate session > 30m!)
			makeReceipt("v1", start + 3_600_000, "Landing", { source: "Google" }),
			makeReceipt("v1", start + 3_600_000 + 45 * 60_000, "Purchase", { source: "" }),
			// v2: Session 1 via Google 20 minutes before q.end, converts in Session 2 via Direct 35 minutes AFTER q.end (55m total, separate session > 30m, inside 60m window!)
			makeReceipt("v2", end - 20 * 60_000, "Landing", { source: "Google" }),
			makeReceipt("v2", end + 35 * 60_000, "Purchase", { source: "" }),
			// v3: Session 1 via Google 20 minutes before q.end, converts 75 minutes after entry (OUTSIDE 60m window!)
			makeReceipt("v3", end - 20 * 60_000, "Landing", { source: "Google" }),
			makeReceipt("v3", end + 55 * 60_000, "Purchase", { source: "" }),
			// v4: Direct-only visitor -> must NOT enter Google-filtered funnel
			makeReceipt("v4", start + 3_600_000, "Landing", { source: "" }),
			makeReceipt("v4", start + 3_600_000 + 45 * 60_000, "Purchase", { source: "" }),
		],
	});

	const reportReq: ReportRequest = {
		teamId: "team-cs",
		siteId: "site-cs",
		timezone: "UTC",
		start,
		end,
		filters: [{ dimension: "source", operator: "is", values: ["Google"] }],
	};

	const bounded = await store.funnel(reportReq, {
		mode: "sequential",
		counting: "visitors",
		crossSession: true,
		windowMinutes: 60,
		steps: [
			{ name: "Landing", kind: "event", value: "Landing", match: "exact" },
			{ name: "Purchase", kind: "event", value: "Purchase", match: "exact" },
		],
	});
	// v1, v2, v3 enter via Google; v1 (Direct follow-up) & v2 (straddling q.end inside 60m) convert; v3 expires!
	expect(bounded.steps.map((s) => s.count)).toEqual([3, 2]);

	// Unlimited cross-session window also catches v3 past q.end.
	const unlimited = await store.funnel(reportReq, {
		mode: "sequential",
		counting: "visitors",
		crossSession: true,
		windowMinutes: 0,
		steps: [
			{ name: "Landing", kind: "event", value: "Landing", match: "exact" },
			{ name: "Purchase", kind: "event", value: "Purchase", match: "exact" },
		],
	});
	expect(unlimited.steps.map((s) => s.count)).toEqual([3, 3]);
});
