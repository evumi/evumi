import {
	HttpError, matchesGoalPath,
	type FunnelDefinition,
	type FunnelResult,
	type FunnelStep,
	type PropertyCondition,
	type ReportRequest,
	type ExploreRequest,
	type ExploreResult,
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
};
/** Receipt/file order is not behavioral order. All sequential analyses exclude tied CE sessions. */
export function journeyCoverage(events: JourneyEvent[]) {
	const sessions = new Set<string>(), timestampOnly = new Set<string>(), ambiguous = new Set<string>();
	const seen = new Map<string, boolean>();
	for (const e of events) {
		sessions.add(e.session);
		const uncertain = e.orderQuality === 'timestamp-only', key = JSON.stringify([e.session, e.time]);
		if (uncertain) timestampOnly.add(e.session);
		if (seen.has(key) && (uncertain || seen.get(key))) ambiguous.add(e.session);
		seen.set(key, uncertain || !!seen.get(key));
	}
	return { events: events.filter(e => !ambiguous.has(e.session)), coverage: { totalSessions: sessions.size, analyzedSessions: sessions.size - ambiguous.size, excludedAmbiguousSessions: ambiguous.size, timestampOnlySessions: timestampOnly.size } };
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
export function funnelResult(
	events: JourneyEvent[],
	definition: FunnelDefinition,
	q: ReportRequest,
	now = Date.now(),
): FunnelResult {
	// Passive pings only participate when a scroll step actually matches; they never break strict behavioral sequences.
  events=events.filter(e=>e.name!=='engagement'||definition.steps.some(s=>s.scrollThreshold!==undefined&&matches(e,s)));
	const assessed = journeyCoverage(events); events = assessed.events;
	const count = definition.steps.length,
		hits = Array.from({ length: count }, () => new Set<string>()),
		durations = new Map<string, number>(),
		pending = new Set<string>();
	let session = "",
		states = new Map<
			string,
			{ progress: number; start: number; key: string }
		>();
	const window = definition.windowMinutes
		? definition.windowMinutes * 60000
		: Infinity;
	const deadline = performance.now() + 5000;
	for (const [index, e] of events.entries()) {
		if (index % 1000 === 0 && performance.now() > deadline)
			throw new HttpError(
				422,
				"Funnel query exceeded its budget; narrow the date range",
			);
		if (e.session !== session) {
			session = e.session;
			states = new Map();
		}
		const matched = definition.steps.map((s) => matches(e, s));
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
          if (i === count - 1) durations.set(candidate.key, Math.min(durations.get(candidate.key) ?? Infinity, (e.time-candidate.start)/1000));
          else remember(bits, candidate);
        }
			} else {
				if (matched[progress]) {
					hits[progress]!.add(candidate.key);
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
			remember(1, { start: e.time, key });
			if (
				e.lastAt > now - 1800000 &&
				(!definition.windowMinutes || e.time + window > now)
			)
				pending.add(e.session);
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
	return {
		coverage: assessed.coverage,
		steps: definition.steps.map((s, i) => ({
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
		})),
		medianSeconds: percentile(0.5),
		p90Seconds: percentile(0.9),
		pendingSessions: pending.size,
		counting: definition.counting,
		mode: definition.mode,
		watermark: events.length ? Math.max(...events.map((e) => e.time)) : null,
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
	const point = (e: JourneyEvent) => ({
		kind: e.name === "pageview" ? ("page" as const) : ("event" as const),
		value: e.name === "pageview" ? e.page : e.name,
	});
	const add = (e: JourneyEvent) => {
		const p = point(e),
			key = JSON.stringify(p),
			row = counts.get(key) || { ...p, sessions: new Set<string>() };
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
					return e && JSON.stringify(point(e)) === JSON.stringify(p);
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
