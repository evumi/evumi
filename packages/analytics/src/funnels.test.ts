import { expect, test } from "bun:test";
import {
	funnelResult,
	exploreResult,
	matchesCondition,
	type JourneyEvent,
} from "./funnels";
import {
	validFunnel,
	type FunnelDefinition,
	type ReportRequest,
} from "@evumi/shared";
const q: ReportRequest = {
	teamId: "team",
	siteId: "site",
	timezone: "UTC",
	start: 1000,
	end: 1000000,
};
const definition = (
	names = ["A", "B", "C"],
	mode: FunnelDefinition["mode"] = "sequential",
): FunnelDefinition => ({
	steps: names.map((value) => ({
		name: value,
		kind: "event",
		value,
		match: "exact",
	})),
	mode,
	windowMinutes: 0,
	counting: "sessions",
});
const events = (
	names: string[],
	session = "s",
	times?: number[],
): JourneyEvent[] =>
	names.map((name, i) => ({
		id: String(i),
		session,
		visitor: "v",
		time: times?.[i] ?? 1000 + i * 1000,
		sequence: String(i),
		name,
		page: "/",
		props: {},
		eligible: true,
		lastAt: 5000,
	}));
const counts = (e: JourneyEvent[], d = definition()) =>
	funnelResult(e, d, q, 10000000).steps.map((s) => s.count);
test("ordered/strict/flexible paths and legitimate repeats have distinct semantics", () => {
	expect(counts(events(["A", "B", "C"]))).toEqual([1, 1, 1]);
	expect(counts(events(["A", "X", "B", "C"]))).toEqual([1, 1, 1]);
	expect(counts(events(["B", "A", "C"]))).toEqual([1, 0, 0]);
	expect(
		counts(events(["A", "X", "B", "C"]), definition(undefined, "strict")),
	).toEqual([1, 0, 0]);
	expect(counts(events(["A", "C"]), definition(undefined, "flexible"))).toEqual(
		[1, 0, 1],
	);
	expect(counts(events(["A"]), definition(["A", "A"]))).toEqual([1, 0]);
	expect(counts(events(["A", "A"]), definition(["A", "A"]))).toEqual([1, 1]);
	expect(counts(events(["A", "B", "A", "B"]), definition(["A", "B"]))).toEqual([
		1, 1,
	]);
});
test("later valid entry survives an earlier expired candidate and no path crosses sessions", () => {
	expect(
		counts(events(["A", "A", "B", "C"], "s", [1000, 300000, 301000, 302000]), {
			...definition(),
			windowMinutes: 5,
		}),
	).toEqual([1, 1, 1]);
	expect(counts([...events(["A"]), ...events(["B", "C"], "other")])).toEqual([
		1, 0, 0,
	]);
	expect(
		counts(events(["A", "B", "C"], "s", [1000, 301001, 302000]), {
			...definition(),
			windowMinutes: 5,
		}),
	).toEqual([1, 0, 0]);
});
test("entry cohort and end boundary do not exclude valid completion events", () => {
	const e = events(["A", "B", "C"]);
	e[1]!.eligible = false;
	e[2]!.eligible = false;
	expect(
		funnelResult(e, definition(), { ...q, end: 1500 }, 10000000).steps.map(
			(s) => s.count,
		),
	).toEqual([1, 1, 1]);
	e[0]!.eligible = false;
	expect(counts(e)).toEqual([0, 0, 0]);
});
test("property AST preserves missing vs empty and validates numeric comparisons", () => {
	expect(
		matchesCondition({}, { key: "plan", operator: "ne", value: "pro" }),
	).toBe(false);
	expect(
		matchesCondition({ plan: "" }, { key: "plan", operator: "exists" }),
	).toBe(true);
	expect(
		matchesCondition(
			{ price: "" },
			{ key: "price", operator: "gte", value: 0 },
		),
	).toBe(false);
	expect(
		matchesCondition(
			{ price: "8", plan: "pro" },
			{
				group: "and",
				conditions: [
					{ key: "price", operator: "gt", value: 5 },
					{
						group: "or",
						conditions: [
							{ key: "plan", operator: "eq", value: "pro" },
							{ key: "plan", operator: "missing" },
						],
					},
				],
			},
		),
	).toBe(true);
	expect(() =>
		validFunnel({
			...definition(),
			steps: [
				{
					...definition().steps[0],
					condition: { key: "x", operator: "gt", value: "3" },
				},
				definition().steps[1],
			],
		}),
	).toThrow();
});
test("journey counts deduplicate sessions and follow actual adjacent events in each direction", () => {
	const e = [...events(["A", "B", "C", "A", "B"]), ...events(["A", "D"], "s2")];
	expect(
		exploreResult(e, {
			direction: "forward",
			path: [{ kind: "event", value: "A" }],
		}),
	).toMatchObject({
		total: 2,
		rows: [
			{ kind: "event", value: "B", count: 1 },
			{ kind: "event", value: "D", count: 1 },
		],
	});
	expect(
		exploreResult(e, {
			direction: "backward",
			path: [{ kind: "event", value: "C" }],
		}).rows,
	).toEqual([{ kind: "event", value: "B", count: 1 }]);
});

test('flexible funnel can skip an optional step matching the same terminal event',()=>{
 const definition=validFunnel({mode:'flexible',counting:'sessions',windowMinutes:0,steps:[{name:'Start',kind:'event',value:'A',match:'exact'},{name:'Optional',kind:'event',value:'B',match:'exact'},{name:'Complete',kind:'event',value:'B',match:'exact'}]});
 const base={session:'s',visitor:'v',page:'/',props:{},eligible:true,lastAt:10000};
 const result=funnelResult([{...base,id:'a',sequence:'1',time:1000,name:'A'},{...base,id:'b',sequence:'2',time:2000,name:'B'}],definition,{teamId:'t',siteId:'s',start:0,end:3000,timezone:'UTC'},10000);
 expect(result.steps.map(s=>s.count)).toEqual([1,1,1]);
});
