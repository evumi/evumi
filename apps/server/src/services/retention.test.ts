import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ControlDatabase, createSegment, saveGoal, savePreferences } from "@evumi/db";
import { defaultPublicSettings, HttpError } from "@evumi/shared";
import type { RetentionReport } from "../../../../packages/shared/src/retention-cohorts";
import type { AnalyticsClient } from "./analytics";
import { retentionModule } from "../module/retention";
import { userPrincipal, type ReportPrincipal } from "./report-principal";
import {
	canViewPublicRetention,
	createRetentionService,
	type RetentionAnalyticsPayload,
} from "./retention";

const dirs: string[] = [];
const dbs: ControlDatabase[] = [];

afterEach(() => {
	for (const db of dbs.splice(0)) db.close();
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createFixture() {
	const dir = mkdtempSync(join(tmpdir(), "evumi-retention-svc-"));
	dirs.push(dir);
	const db = new ControlDatabase(join(dir, "control.sqlite"));
	dbs.push(db);

	const now = Date.now();
	const ownerId = "user-owner";
	const outsiderId = "user-outsider";
	const teamId = "team-1";
	const siteId = "site-1";

	db.sqlite
		.query("INSERT INTO user(id,name,email,email_verified,created_at,updated_at) VALUES (?,?,?,1,?,?)")
		.run(ownerId, "Owner", "owner@example.com", now, now);
	db.sqlite
		.query("INSERT INTO user(id,name,email,email_verified,created_at,updated_at) VALUES (?,?,?,1,?,?)")
		.run(outsiderId, "Outsider", "outsider@example.com", now, now);
	db.sqlite
		.query("INSERT INTO teams(id,name,slug,created_at) VALUES (?,?,?,?)")
		.run(teamId, "Acme", "acme01", now);
	db.sqlite
		.query("INSERT INTO memberships(team_id,user_id,role,created_at) VALUES (?,?,?,?)")
		.run(teamId, ownerId, "owner", now);
	db.sqlite
		.query("INSERT INTO sites(id,team_id,domain,timezone,created_at,name) VALUES (?,?,?,?,?,?)")
		.run(siteId, teamId, "example.com", "America/New_York", now, "Example");
	db.sqlite
		.query("INSERT INTO site_domains(domain,site_id) VALUES (?,?)")
		.run("example.com", siteId);

	const calls: Array<{ path: string; payload: RetentionAnalyticsPayload }> = [];
	const mockReport = (identityMode: "cookieless" | "browser"): RetentionReport => ({
		interval: "day",
		maxBuckets: 14,
		totalCohorts: 1,
		totalUsers: 5,
		averageRetention: [{ offset: 0, visitors: 5, eligibleUsers: 5, rate: 100 }],
		cohorts: [{ cohort: "2026-03-01", size: 5, buckets: [{ offset: 0, visitors: 5, rate: 100 }] }],
		identityMode,
		multiDayReliable: identityMode === "browser",
	});

	const analytics = (async (path: string, payload?: unknown) => {
		const typed = payload as RetentionAnalyticsPayload;
		calls.push({ path, payload: typed });
		return mockReport(typed.identityMode);
	}) as AnalyticsClient;

	const service = createRetentionService({ db, analytics });
	return { db, service, calls, ownerId, outsiderId, teamId, siteId };
}

const START = Date.UTC(2026, 2, 1);
const END = Date.UTC(2026, 2, 15);

describe("createRetentionService", () => {
	test("authorizes site members, reads visitorIdentity preference, and forwards query to analytics", async () => {
		const { db, service, calls, ownerId, outsiderId, siteId, teamId } = createFixture();

		// Default preference is cookieless
		const res1 = await service.query(userPrincipal(ownerId), siteId, {
			start: START,
			end: END,
			interval: "day",
		});
		expect(res1.identityMode).toBe("cookieless");
		expect(res1.multiDayReliable).toBe(false);
		expect(calls).toHaveLength(1);
		expect(calls[0]!.path).toBe("/retention");
		expect(calls[0]!.payload).toMatchObject({
			teamId,
			siteId,
			timezone: "America/New_York",
			interval: "day",
			maxBuckets: 14,
			identityMode: "cookieless",
			cohortEvent: { kind: "any" },
			returnEvent: { kind: "any" },
		});

		// Enable browser anonymous ID preference
		savePreferences(db, ownerId, siteId, { visitorIdentity: "browser" });
		const res2 = await service.query(userPrincipal(ownerId), siteId, {
			start: START,
			end: END,
			interval: "week",
			maxBuckets: 10,
		});
		expect(res2.identityMode).toBe("browser");
		expect(res2.multiDayReliable).toBe(true);
		expect(calls[1]!.payload.identityMode).toBe("browser");
		expect(calls[1]!.payload.maxBuckets).toBe(10);

		// Unauthorized user & anonymous user on private site are rejected
		await expect(
			service.query(userPrincipal(outsiderId), siteId, { start: START, end: END, interval: "day" }),
		).rejects.toMatchObject({ status: 404 });
		await expect(
			service.query(userPrincipal(null), siteId, { start: START, end: END, interval: "day" }),
		).rejects.toMatchObject({ status: 401 });
		await expect(
			service.query(userPrincipal(null), siteId, { start: START, end: END, interval: "day" }, true),
		).rejects.toMatchObject({ status: 401 });
	});

	test("expands saved segment filters and resolves goalDefinitions for filters and cohort/return goals", async () => {
		const { db, service, calls, ownerId, siteId } = createFixture();

		const goal = saveGoal(db, ownerId, siteId, {
			name: "Signup",
			kind: "event",
			value: "Signup",
		});
		const segment = createSegment(db, ownerId, siteId, {
			name: "US Google",
			type: "site",
			filters: [
				{ dimension: "country", operator: "is", values: ["US"] },
				{ dimension: "source", operator: "is", values: ["Google"] },
			],
		});

		await service.query(userPrincipal(ownerId), siteId, {
			start: START,
			end: END,
			interval: "day",
			cohortEvent: { kind: "goal", goalId: goal.id },
			returnEvent: { kind: "any" },
			filters: [{ dimension: "segment", operator: "is", values: [segment.id] }],
		});

		expect(calls).toHaveLength(1);
		expect(calls[0]!.payload.filters).toEqual([
			{ dimension: "country", operator: "is", values: ["US"] },
			{ dimension: "source", operator: "is", values: ["Google"] },
		]);
		expect(calls[0]!.payload.goalDefinitions).toEqual([goal]);

		// Unknown goalId is rejected with 404 before forwarding to analytics
		await expect(
			service.query(userPrincipal(ownerId), siteId, {
				start: START,
				end: END,
				interval: "day",
				cohortEvent: { kind: "goal", goalId: "non-existent" },
			}),
		).rejects.toMatchObject({ status: 404 });
		expect(calls).toHaveLength(1);
	});

	test("enforces fail-closed public sharing policy, path hiding, and section checks", async () => {
		const { db, service, calls, ownerId, siteId } = createFixture();
		const segment = createSegment(db, ownerId, siteId, {
			name: "Private segment",
			type: "personal",
			filters: [{ dimension: "country", operator: "is", values: ["US"] }],
		});

		// Make site public WITHOUT explicit retention section -> denied (403)
		const baseSettings = defaultPublicSettings();
		db.sqlite
			.query("UPDATE sites SET is_public=1, public_settings=? WHERE id=?")
			.run(JSON.stringify(baseSettings), siteId);

		await expect(
			service.query(userPrincipal(null), siteId, { start: START, end: END, interval: "day" }, true),
		).rejects.toMatchObject({ status: 403 });

		// Explicitly enable retention section + hidePaths (wrap reportSite to preserve
		// sections.retention before packages/shared/src/public-sharing.ts adds it to publicSections)
		const retentionEnabled = {
			...baseSettings,
			hidePaths: true,
			sections: { ...baseSettings.sections, events: false },
		};
		db.sqlite
			.query("UPDATE sites SET public_settings=? WHERE id=?")
			.run(JSON.stringify(retentionEnabled), siteId);

		const origReportSite = db.reportSite.bind(db);
		const dbWithRetentionSection = Object.assign(Object.create(Object.getPrototypeOf(db)), db, {
			reportSite(userId: string | null, id: string) {
				const s = origReportSite(userId, id);
				return {
					...s,
					publicSettings: s.publicSettings
						? {
								...s.publicSettings,
								sections: {
									...s.publicSettings.sections,
									retention: true,
								} as typeof s.publicSettings.sections,
							}
						: undefined,
				};
			},
		}) as ControlDatabase;
		const publicService = createRetentionService({
			db: dbWithRetentionSection,
			analytics: (async (path: string, payload?: unknown) => {
				const typed = payload as RetentionAnalyticsPayload;
				calls.push({ path, payload: typed });
				return {
					interval: typed.interval,
					maxBuckets: typed.maxBuckets,
					totalCohorts: 1,
					totalUsers: 5,
					averageRetention: [{ offset: 0, visitors: 5, eligibleUsers: 5, rate: 100 }],
					cohorts: [{ cohort: "2026-03-01", size: 5, buckets: [{ offset: 0, visitors: 5, rate: 100 }] }],
					identityMode: typed.identityMode,
					multiDayReliable: typed.identityMode === "browser",
				};
			}) as AnalyticsClient,
		});

		// Basic public retention query succeeds
		const pub = await publicService.query(
			userPrincipal(null),
			siteId,
			{ start: START, end: END, interval: "day" },
			true,
		);
		expect(pub.totalUsers).toBe(5);
		expect(calls).toHaveLength(1);

		// Public viewer cannot probe hidden pathnames via cohortEvent/returnEvent
		await expect(
			publicService.query(
				userPrincipal(null),
				siteId,
				{
					start: START,
					end: END,
					interval: "day",
					cohortEvent: { kind: "pageview", pathname: "/secret" },
				},
				true,
			),
		).rejects.toMatchObject({ status: 403 });

		// Public viewer cannot query disabled events section
		await expect(
			publicService.query(
				userPrincipal(null),
				siteId,
				{
					start: START,
					end: END,
					interval: "day",
					returnEvent: { kind: "event", name: "Checkout" },
				},
				true,
			),
		).rejects.toMatchObject({ status: 403 });

		// Public viewer cannot apply saved segments
		await expect(
			publicService.query(
				userPrincipal(null),
				siteId,
				{
					start: START,
					end: END,
					interval: "day",
					filters: [{ dimension: "segment", operator: "is", values: [segment.id] }],
				},
				true,
			),
		).rejects.toMatchObject({ status: 404 });

		// Grant principal without access to site is rejected
		const badGrant: ReportPrincipal = {
			kind: "grant",
			grantId: "g-1",
			teamId: "team-1",
			siteIds: ["other-site"],
			scopes: ["analytics:read"],
		};
		await expect(
			service.query(badGrant, siteId, { start: START, end: END, interval: "day" }),
		).rejects.toMatchObject({ status: 404 });

		// Helper check
		expect(canViewPublicRetention({ id: siteId, teamId: "team-1", domain: "example.com", timezone: "UTC", createdAt: 0, publicAccess: false })).toBe(true);
		expect(canViewPublicRetention({ id: siteId, teamId: "team-1", domain: "example.com", timezone: "UTC", createdAt: 0, publicAccess: true, publicSettings: baseSettings })).toBe(false);
	});

	test("retentionModule serves POST /sites/:id/reports/retention with session auth and abort forwarding", async () => {
		const { db, ownerId, siteId } = createFixture();
		const receivedSignals: Array<AbortSignal | undefined> = [];
		const analytics = (async (_path: string, payload?: unknown, options?: { signal?: AbortSignal }) => {
			receivedSignals.push(options?.signal);
			const typed = payload as RetentionAnalyticsPayload;
			return {
				interval: typed.interval,
				maxBuckets: typed.maxBuckets,
				totalCohorts: 0,
				totalUsers: 0,
				averageRetention: [],
				cohorts: [],
				identityMode: typed.identityMode,
				multiDayReliable: typed.identityMode === "browser",
			} satisfies RetentionReport;
		}) as AnalyticsClient;

		let sessionUserId: string | null = ownerId;
		const fakeAuth = {
			api: {
				getSession: async () => (sessionUserId ? { user: { id: sessionUserId } } : null),
			},
		} as unknown as Parameters<typeof retentionModule>[0]["auth"];

		const app = retentionModule({ auth: fakeAuth, db, analytics }).onError(({ error, set }) => {
			const resolved = error instanceof HttpError ? error : error instanceof Error && error.cause instanceof HttpError ? error.cause : error;
			set.status = resolved instanceof HttpError ? resolved.status : 500;
			return { error: resolved instanceof Error ? resolved.message : "Error" };
		});

		const okRes = await app.handle(
			new Request(`http://localhost/sites/${siteId}/reports/retention`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ start: START, end: END, interval: "week" }),
			}),
		);
		expect(okRes.status).toBe(200);
		const body = (await okRes.json()) as RetentionReport;
		expect(body.interval).toBe("week");
		expect(body.maxBuckets).toBe(8);
		expect(receivedSignals).toHaveLength(1);
		expect(receivedSignals[0]).toBeDefined();

		// Unauthenticated request to private site returns 401
		sessionUserId = null;
		const unauthRes = await app.handle(
			new Request(`http://localhost/sites/${siteId}/reports/retention`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ start: START, end: END, interval: "day" }),
			}),
		);
		expect(unauthRes.status).toBe(401);
	});
});
