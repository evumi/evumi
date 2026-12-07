import { describe, expect, test } from "bun:test";
import { HttpError } from "./index";
import {
	RETENTION_DEFAULT_BUCKETS,
	RETENTION_MAX_BUCKETS,
	validRetentionEventSpec,
	validRetentionInterval,
	validRetentionRequest,
} from "./retention-cohorts";

const DAY = 86_400_000;
const START = Date.UTC(2026, 2, 1);
const END = Date.UTC(2026, 2, 15);

describe("validRetentionRequest", () => {
	test("applies defaults per interval", () => {
		expect(validRetentionRequest({ start: START, end: END })).toEqual({
			start: START,
			end: END,
			interval: "day",
			maxBuckets: RETENTION_DEFAULT_BUCKETS.day,
			cohortEvent: { kind: "any" },
			returnEvent: { kind: "any" },
			filters: [],
			includeImported: true,
		});

		expect(validRetentionRequest({ start: START, end: END, interval: "week" }).maxBuckets).toBe(8);
		expect(validRetentionRequest({ start: START, end: END, interval: "month" }).maxBuckets).toBe(6);
	});

	test("accepts valid maxBuckets up to per-interval cap and rejects out-of-bounds", () => {
		expect(
			validRetentionRequest({ start: START, end: END, interval: "day", maxBuckets: RETENTION_MAX_BUCKETS.day })
				.maxBuckets,
		).toBe(30);
		expect(
			validRetentionRequest({ start: START, end: END, interval: "week", maxBuckets: RETENTION_MAX_BUCKETS.week })
				.maxBuckets,
		).toBe(16);
		expect(
			validRetentionRequest({ start: START, end: END, interval: "month", maxBuckets: RETENTION_MAX_BUCKETS.month })
				.maxBuckets,
		).toBe(12);

		for (const [interval, bad] of [
			["day", 0],
			["day", -1],
			["day", 31],
			["day", 14.5],
			["week", 17],
			["month", 13],
			["day", "14"],
		] as const) {
			expect(() => validRetentionRequest({ start: START, end: END, interval, maxBuckets: bad })).toThrow(HttpError);
		}
	});

	test("validates date ranges strictly", () => {
		expect(() => validRetentionRequest(null)).toThrow(HttpError);
		expect(() => validRetentionRequest([])).toThrow(HttpError);
		expect(() => validRetentionRequest({ start: END, end: START, interval: "day" })).toThrow(HttpError);
		expect(() => validRetentionRequest({ start: START, end: START, interval: "day" })).toThrow(HttpError);
		expect(() => validRetentionRequest({ start: -1, end: END, interval: "day" })).toThrow(HttpError);
		expect(() => validRetentionRequest({ start: START, end: START + 101 * 366 * DAY, interval: "day" })).toThrow(
			HttpError,
		);
		expect(() => validRetentionRequest({ start: 1.5, end: END, interval: "day" })).toThrow(HttpError);
	});

	test("rejects invalid intervals and includeImported", () => {
		expect(() => validRetentionInterval("hour")).toThrow(HttpError);
		expect(() => validRetentionInterval("")).toThrow(HttpError);
		expect(() => validRetentionRequest({ start: START, end: END, interval: "quarter" })).toThrow(HttpError);
		expect(() => validRetentionRequest({ start: START, end: END, interval: null })).toThrow(HttpError);
		expect(() => validRetentionRequest({ start: START, end: END, interval: "day", includeImported: "yes" })).toThrow(
			HttpError,
		);
		expect(
			validRetentionRequest({ start: START, end: END, interval: "day", includeImported: false }).includeImported,
		).toBe(false);
	});

	test("validates cohortEvent and returnEvent specs", () => {
		expect(validRetentionEventSpec(undefined)).toEqual({ kind: "any" });
		expect(validRetentionEventSpec({ kind: "any" })).toEqual({ kind: "any" });
		expect(validRetentionEventSpec({ kind: "pageview" })).toEqual({ kind: "pageview" });
		expect(validRetentionEventSpec({ kind: "pageview", pathname: "" })).toEqual({ kind: "pageview" });
		expect(validRetentionEventSpec({ kind: "pageview", pathname: " /pricing " })).toEqual({
			kind: "pageview",
			pathname: "/pricing",
		});
		expect(validRetentionEventSpec({ kind: "event", name: "Signup" })).toEqual({ kind: "event", name: "Signup" });
		expect(validRetentionEventSpec({ kind: "goal", goalId: "goal-1" })).toEqual({ kind: "goal", goalId: "goal-1" });

		expect(() => validRetentionEventSpec({ kind: "unknown" })).toThrow(HttpError);
		expect(() => validRetentionEventSpec({ kind: "pageview", pathname: "pricing" })).toThrow(HttpError);
		expect(() => validRetentionEventSpec({ kind: "pageview", pathname: "/bad\npath" })).toThrow(HttpError);
		expect(() => validRetentionEventSpec({ kind: "pageview", pathname: 123 })).toThrow(HttpError);
		expect(() => validRetentionEventSpec({ kind: "event", name: "" })).toThrow(HttpError);
		expect(() => validRetentionEventSpec({ kind: "event", name: "engagement" })).toThrow(HttpError);
		expect(() => validRetentionEventSpec({ kind: "goal", goalId: "" })).toThrow(HttpError);
	});

	test("reuses validFilters validation", () => {
		const valid = validRetentionRequest({
			start: START,
			end: END,
			interval: "day",
			filters: [
				{ dimension: "source", operator: "is", values: ["Google"] },
				{ dimension: "prop:plan", operator: "is_set", values: [] },
			],
		});
		expect(valid.filters).toHaveLength(2);

		expect(() =>
			validRetentionRequest({
				start: START,
				end: END,
				interval: "day",
				filters: [{ dimension: "bogus", operator: "is", values: ["x"] }],
			}),
		).toThrow(HttpError);

		expect(() =>
			validRetentionRequest({
				start: START,
				end: END,
				interval: "day",
				filters: Array.from({ length: 13 }, (_, i) => ({
					dimension: "country",
					operator: "is",
					values: [`C${i}`],
				})),
			}),
		).toThrow(HttpError);
	});
});
