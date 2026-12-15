import {
	HttpError, matchesGoalPath,
	aggregateRevenueBuckets,
	divideAndRoundMilliunits,
	parseDecimalToMilliunits,
	type FunnelDefinition,
	type FunnelResult,
	type FunnelStep,
	type PropertyCondition,
	type ReportRequest,
	type ExploreRequest,
	type ExploreResult,
	type RevenueCurrencyBucket,
	type RevenueMetricValue,
} from "@evumi/shared";
export type JourneyEvent = {
	id: string;
	session: string;
	visitor: string;
	time: number;
	sequence: string;
	name: string;
	page: string;
	props: Record<string, string>;
	eligible: boolean;
	lastAt: number;
	orderQuality?: string;
	scrollDepth?: number | null;
	revenueAmount?: string | number | null;
	revenueCurrency?: string | null;
	revenueReportingAmount?: string | number | null;
	revenueReportingCurrency?: string | null;
};
function isReliableOrderQuality(orderQuality?: string): boolean {
	return (
		orderQuality === undefined ||
		orderQuality === "received" ||
		orderQuality === "reliable"
	);
}
/** Receipt/file order is not behavioral order. All sequential analyses exclude tied CE sessions. */
export function journeyCoverage(
	events: JourneyEvent[],
	options: { crossSession?: boolean; strict?: boolean } = {},
) {
	const sessions = new Set<string>(),
		timestampOnly = new Set<string>(),
		ambiguous = new Set<string>();
	const seen = new Map<string, boolean>();
	const visitorSessions = new Map<string, Set<string>>();
	const ambiguousVisitors = new Set<string>();
	for (const e of events) {
		if (e.session) sessions.add(e.session);
		if (options.crossSession && e.session) {
			let vs = visitorSessions.get(e.visitor);
			if (!vs) {
				vs = new Set<string>();
				visitorSessions.set(e.visitor, vs);
			}
			vs.add(e.session);
		}
		const uncertain = !isReliableOrderQuality(e.orderQuality);
		if (e.orderQuality === "timestamp-only" && e.session) timestampOnly.add(e.session);
		if (options.crossSession && options.strict && uncertain) {
			ambiguousVisitors.add(e.visitor);
		}
		const key = `${e.time}:${options.crossSession ? e.visitor : e.session}`;
		if (seen.has(key) && (uncertain || seen.get(key))) {
			if (e.session) ambiguous.add(e.session);
			if (options.crossSession) ambiguousVisitors.add(e.visitor);
		}
		seen.set(key, uncertain || !!seen.get(key));
	}
	if (options.crossSession) {
		for (const visitor of ambiguousVisitors) {
			for (const session of visitorSessions.get(visitor) || []) {
				ambiguous.add(session);
			}
		}
	}
	return {
		events: events.filter((e) =>
			options.crossSession
				? !ambiguousVisitors.has(e.visitor) && (!e.session || !ambiguous.has(e.session))
				: !ambiguous.has(e.session),
		),
		coverage: {
			totalSessions: sessions.size,
			analyzedSessions: sessions.size - ambiguous.size,
			excludedAmbiguousSessions: ambiguous.size,
			timestampOnlySessions: timestampOnly.size,
		},
	};
}
export function matchesCondition(
	props: Record<string, string>,
	c: PropertyCondition,
): boolean {
	if ("group" in c)
		return c.group === "and"
			? c.conditions.every((x) => matchesCondition(props, x))
			: c.conditions.some((x) => matchesCondition(props, x));
	const exists = Object.hasOwn(props, c.key),
		value = props[c.key];
	if (c.operator === "missing") return !exists;
	if (c.operator === "exists") return exists;
	if (!exists) return false;
	if (c.operator === "eq") return value === c.value;
	if (c.operator === "ne") return value !== c.value;
	if (c.operator === "contains") return value!.includes(String(c.value));
	if (!value?.trim() || !Number.isFinite(Number(value))) return false;
	const n = Number(value),
		expected = Number(c.value);
	return c.operator === "gt"
		? n > expected
		: c.operator === "gte"
			? n >= expected
			: c.operator === "lt"
				? n < expected
				: n <= expected;
}
function matches(e: JourneyEvent, s: FunnelStep) {
	return (
		(s.kind === "event"
			? e.name === s.value
			: e.name === (s.scrollThreshold === undefined ? "pageview" : "engagement") &&
        (s.scrollThreshold === undefined || e.scrollDepth != null && e.scrollDepth >= s.scrollThreshold && e.scrollDepth <= 100) &&
				(s.match === "glob" ? matchesGoalPath(e.page,s.value) : s.match === "prefix"
					? e.page.startsWith(s.value)
					: e.page === s.value)) &&
		(!s.condition || matchesCondition(e.props, s.condition))
	);
}
function compareSequence(a: string, b: string): number {
	if (/^-?\d+$/.test(a) && /^-?\d+$/.test(b)) {
		const ba = BigInt(a),
			bb = BigInt(b);
		return ba < bb ? -1 : ba > bb ? 1 : 0;
	}
	return a < b ? -1 : a > b ? 1 : 0;
}
export function funnelResult(
	events: JourneyEvent[],
	definition: FunnelDefinition,
	q: ReportRequest,
	now = Date.now(),
	precomputed?: { coverage: FunnelResult["coverage"]; watermark: number | null },
): FunnelResult {
	// Passive pings only participate when a scroll step actually matches; they never break strict behavioral sequences.
	if (!precomputed) {
		events = events.filter(
			(e) =>
				e.name !== "engagement" ||
				definition.steps.some(
					(s) => s.scrollThreshold !== undefined && matches(e, s),
				),
		);
	}
	const crossSession = Boolean(
		definition.crossSession && definition.counting === "visitors",
	);
	let coverage: FunnelResult["coverage"];
	if (precomputed) {
		coverage = precomputed.coverage;
	} else {
		const assessed = journeyCoverage(events, {
			crossSession,
			strict: definition.mode === "strict",
		});
		events = assessed.events;
		coverage = assessed.coverage;
	}
	if (crossSession) {
		events = [...events].sort(
			(a, b) =>
				(a.visitor < b.visitor ? -1 : a.visitor > b.visitor ? 1 : 0) ||
				a.time - b.time ||
				compareSequence(a.sequence, b.sequence) ||
				(a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
		);
	}
	const count = definition.steps.length,
		hits = Array.from({ length: count }, () => new Set<string>()),
		stepRevenue = Array.from({ length: count }, () => new Map<string, { amountMilli: bigint; currency: string }>()),
		durations = new Map<string, number>(),
		pending = new Set<string>();
	const recordRevenue = (stepIndex: number, e: JourneyEvent) => {
		const bucket = stepRevenue[stepIndex]!;
		if (bucket.has(e.id)) return;
		const stepCurrency = definition.steps[stepIndex]?.currency;
		const srcCur = e.revenueCurrency?.trim().toUpperCase() || "";
		const srcAmt = srcCur ? parseDecimalToMilliunits(e.revenueAmount) : null;
		const repCur = e.revenueReportingCurrency?.trim().toUpperCase() || "";
		const repAmt = repCur ? parseDecimalToMilliunits(e.revenueReportingAmount) : null;
		const rates = q.exchangeRates || {};
		const repTarget = q.reportingCurrency?.trim().toUpperCase() || "";
		const hasValidSrc = srcAmt !== null && /^[A-Z]{3}$/.test(srcCur);
		const hasValidRep = repAmt !== null && /^[A-Z]{3}$/.test(repCur);
		const hasRate = (cur: string) => typeof rates[cur] === "number" && rates[cur]! > 0;
		let amountMilli: bigint | null = null;
		let currency = "";
		if (stepCurrency) {
			if (hasValidSrc && srcCur === stepCurrency) {
				amountMilli = srcAmt;
				currency = srcCur;
			} else if (hasValidRep && repCur === stepCurrency) {
				amountMilli = repAmt;
				currency = repCur;
			} else if (repTarget === stepCurrency && hasValidSrc && hasRate(srcCur)) {
				amountMilli = srcAmt;
				currency = srcCur;
			} else if (repTarget === stepCurrency && hasValidRep && hasRate(repCur)) {
				amountMilli = repAmt;
				currency = repCur;
			}
		} else if (repTarget && hasValidSrc && srcCur === repTarget) {
			amountMilli = srcAmt;
			currency = srcCur;
		} else if (repTarget && hasValidRep && repCur === repTarget) {
			amountMilli = repAmt;
			currency = repCur;
		} else if (repTarget && hasValidSrc && hasRate(srcCur)) {
			amountMilli = srcAmt;
			currency = srcCur;
		} else if (repTarget && hasValidRep && hasRate(repCur)) {
			amountMilli = repAmt;
			currency = repCur;
		} else if (hasValidSrc) {
			amountMilli = srcAmt;
			currency = srcCur;
		} else if (hasValidRep) {
			amountMilli = repAmt;
			currency = repCur;
		}
		if (amountMilli !== null && currency) bucket.set(e.id, { amountMilli, currency });
	};
	let group = "",
		states = new Map<
			string,
			{ progress: number; start: number; key: string }
		>();
	const window = definition.windowMinutes
		? definition.windowMinutes * 60000
		: Infinity;
	const deadline = performance.now() + 5000;
	const step0 = definition.steps[0]!;
	const matched = new Array<boolean>(count);
	for (let index = 0; index < events.length; index++) {
		const e = events[index]!;
		if ((index & 1023) === 0 && performance.now() > deadline)
			throw new HttpError(
				422,
				"Funnel query exceeded its budget; narrow the date range",
			);
		const nextGroup = crossSession ? e.visitor : e.session;
		if (nextGroup !== group) {
			group = nextGroup;
			if (states.size) states.clear();
		}
		if (!states.size) {
			if (!matches(e, step0)) continue;
			if (e.eligible && e.time >= q.start && e.time < q.end) {
				const key = definition.counting === "sessions" ? e.session : e.visitor;
				hits[0]!.add(key);
				recordRevenue(0, e);
				states.set("1:" + key, { start: e.time, key, progress: 1 });
				const isPending = crossSession
					? definition.windowMinutes > 0
						? now - e.time <= window
						: q.end > now
					: e.lastAt > now - 1800000 &&
						(!definition.windowMinutes || e.time + window > now);
				if (isPending) pending.add(crossSession ? key : e.session);
			}
			continue;
		}
		for (let i = 0; i < count; i++) matched[i] = matches(e, definition.steps[i]!);
		const next = new Map<
			string,
			{ progress: number; start: number; key: string }
		>();
		const remember = (
			progress: number,
			candidate: { start: number; key: string },
		) => {
			const id = progress + ":" + candidate.key,
				previous = next.get(id);
			if (!previous || candidate.start > previous.start)
				next.set(id, { ...candidate, progress });
		};
		for (const candidate of states.values()) {
			const progress = candidate.progress;
			if (e.time - candidate.start > window) continue;
			if (definition.mode === "flexible") {
        // Keep alternative assignments when one event matches an optional and the terminal step.
        // Each branch consumes the observation only once; a later event can complete another branch.
        remember(progress, candidate);
        for (let i = 1; i < count; i++) {
          if ((progress & (1 << i)) || !matched[i]) continue;
          const bits = progress | (1 << i);
          hits[i]!.add(candidate.key);
          recordRevenue(i, e);
          if (i === count - 1) durations.set(candidate.key, Math.min(durations.get(candidate.key) ?? Infinity, (e.time-candidate.start)/1000));
          else remember(bits, candidate);
        }
			} else {
				if (matched[progress]) {
					hits[progress]!.add(candidate.key);
					recordRevenue(progress, e);
					if (progress === count - 1)
						durations.set(
							candidate.key,
							Math.min(
								durations.get(candidate.key) ?? Infinity,
								(e.time - candidate.start) / 1000,
							),
						);
					else remember(progress + 1, candidate);
				}
				if (definition.mode === "sequential") remember(progress, candidate);
			}
		}
		if (matched[0] && e.eligible && e.time >= q.start && e.time < q.end) {
			const key = definition.counting === "sessions" ? e.session : e.visitor;
			hits[0]!.add(key);
			recordRevenue(0, e);
			remember(1, { start: e.time, key });
			const isPending = crossSession
				? definition.windowMinutes > 0
					? now - e.time <= window
					: q.end > now
				: e.lastAt > now - 1800000 &&
					(!definition.windowMinutes || e.time + window > now);
			if (isPending) pending.add(crossSession ? key : e.session);
		}
		states = next;
	}
	const counts = hits.map((s) => s.size),
		samples = [...durations.values()].sort((a, b) => a - b);
	const percentile = (p: number) => {
		if (!samples.length) return null;
		const i = (samples.length - 1) * p,
			lo = Math.floor(i),
			hi = Math.ceil(i);
		return samples[lo]! + (samples[hi]! - samples[lo]!) * (i - lo);
	};
	let watermark: number | null = precomputed ? precomputed.watermark : null;
	if (!precomputed && events.length) {
		let maxTime = -Infinity;
		for (const e of events) if (e.time > maxTime) maxTime = e.time;
		watermark = maxTime;
	}
	return {
		coverage,
		steps: definition.steps.map((s, i) => {
			const byCurrency = new Map<string, RevenueCurrencyBucket>();
			for (const entry of stepRevenue[i]!.values()) {
				const prev = byCurrency.get(entry.currency);
				if (prev) {
					prev.totalMilliunits += entry.amountMilli;
					prev.conversions += 1;
				} else {
					byCurrency.set(entry.currency, {
						currency: entry.currency,
						totalMilliunits: entry.amountMilli,
						conversions: 1,
					});
				}
			}
			const buckets = [...byCurrency.values()].sort((a, b) =>
				a.currency < b.currency ? -1 : a.currency > b.currency ? 1 : 0,
			);
			const agg = buckets.length
				? aggregateRevenueBuckets(buckets, {
						reportingCurrency: q.reportingCurrency,
						exchangeRates: q.exchangeRates,
					})
				: null;
			const entrants = counts[0]!;
			const revenuePerVisitor: RevenueMetricValue[] | undefined =
				agg && agg.revenue.length && entrants > 0
					? buckets.map((b) => ({
							currency: b.currency,
							value: divideAndRoundMilliunits(b.totalMilliunits, BigInt(entrants), 2),
						}))
					: undefined;
			const reportingRevenuePerVisitor: RevenueMetricValue | undefined =
				agg?.reportingRevenue && agg.reportingTotalMilliunits !== undefined && entrants > 0
					? {
							currency: agg.reportingRevenue.currency,
							value: divideAndRoundMilliunits(
								agg.reportingTotalMilliunits,
								BigInt(entrants),
								2,
							),
						}
					: undefined;
			return {
				name: s.name,
				count: counts[i]!,
				rate: counts[0] ? (counts[i]! / counts[0]) * 100 : null,
				continuation:
					i && definition.mode !== "flexible" && counts[i - 1]
						? (counts[i]! / counts[i - 1]!) * 100
						: null,
				dropped:
					i && definition.mode !== "flexible"
						? counts[i - 1]! - counts[i]!
						: null,
				...(agg && agg.revenue.length ? { revenue: agg.revenue } : {}),
				...(agg?.reportingRevenue ? { reportingRevenue: agg.reportingRevenue } : {}),
				...(revenuePerVisitor?.length ? { revenuePerVisitor } : {}),
				...(reportingRevenuePerVisitor ? { reportingRevenuePerVisitor } : {}),
			};
		}),
		medianSeconds: percentile(0.5),
		p90Seconds: percentile(0.9),
		pendingSessions: pending.size,
		counting: definition.counting,
		mode: definition.mode,
		watermark,
	};
}
export function exploreResult(
	events: JourneyEvent[],
	request: ExploreRequest,
): ExploreResult {
	const assessed = journeyCoverage(events); events = assessed.events;
	const groups = new Map<string, JourneyEvent[]>();
	for (const e of events) {
		const rows = groups.get(e.session) || [];
		rows.push(e);
		groups.set(e.session, rows);
	}
	const counts = new Map<
			string,
			{ kind: "page" | "event"; value: string; sessions: Set<string> }
		>(),
		total = new Set<string>(),
		ended = new Set<string>(),
		hasNext = new Set<string>();
	const add = (e: JourneyEvent) => {
		const kind = e.name === "pageview" ? ("page" as const) : ("event" as const),
			value = e.name === "pageview" ? e.page : e.name,
			key = `${kind}:${value}`,
			row = counts.get(key) || { kind, value, sessions: new Set<string>() };
		row.sessions.add(e.session);
		counts.set(key, row);
	};
	for (const [session, original] of groups) {
		const rows =
			request.direction === "backward" ? [...original].reverse() : original;
		if (!request.path.length) {
			for (const e of rows)
				if (e.eligible) {
					add(e);
					total.add(session);
				}
			continue;
		}
		for (let i = 0; i < rows.length; i++) {
			if (!rows[i]!.eligible) continue;
			if (
				!request.path.every((p, j) => {
					const e = rows[i + j];
					if (!e) return false;
					const kind = e.name === "pageview" ? "page" : "event";
					const value = e.name === "pageview" ? e.page : e.name;
					return kind === p.kind && value === p.value;
				})
			)
				continue;
			total.add(session);
			const next = rows[i + request.path.length];
			if (next) {
				add(next);
				hasNext.add(session);
			} else ended.add(session);
		}
	}
	const ranked = [...counts.values()]
		.map((r) => ({ kind: r.kind, value: r.value, count: r.sessions.size }))
		.sort((a, b) => b.count - a.count || a.value.localeCompare(b.value));
	return {
		coverage: assessed.coverage,
		rows: ranked.slice(0, 50),
		hasMore: ranked.length > 50,
		total: total.size,
		ended: [...ended].filter((s) => !hasNext.has(s)).length,
	};
}
