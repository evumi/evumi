import {
	grantSite,
	segmentFilters,
	siteGoals,
	sitePreferences,
	type ControlDatabase,
} from "@evumi/db";
import {
	ERROR_EVENT_NAME,
	HttpError,
	WEB_VITALS_EVENT_NAME,
	canFilterDimension,
	canViewSection,
	expandSegmentFilters,
	object,
	type GoalDefinition,
	type Site,
} from "@evumi/shared";
// TODO(wire): import from "@evumi/shared" once re-exported in packages/shared/src/index.ts.
import {
	validRetentionRequest,
	type RetentionEventSpec,
	type RetentionReport,
	type ValidatedRetentionRequest,
} from "../../../../packages/shared/src/retention-cohorts";
import type { AnalyticsClient, AnalyticsTiming } from "./analytics";
import { publicReportData } from "./public-reports";
import type { ReportPrincipal } from "./report-principal";

export type RetentionServiceDeps = {
	db: ControlDatabase;
	analytics: AnalyticsClient;
};

export type RetentionAnalyticsPayload = {
	teamId: string;
	siteId: string;
	timezone: string;
	start: number;
	end: number;
	interval: ValidatedRetentionRequest["interval"];
	maxBuckets: number;
	cohortEvent: ValidatedRetentionRequest["cohortEvent"];
	returnEvent: ValidatedRetentionRequest["returnEvent"];
	filters: ValidatedRetentionRequest["filters"];
	includeImported: boolean;
	identityMode: "cookieless" | "browser";
	goalDefinitions?: GoalDefinition[];
};

/**
 * Checks whether a public/anonymous viewer may access cohort retention for this site.
 * Fail-closed unless `publicSettings.sections.retention` is explicitly enabled (`true`).
 */
export function canViewPublicRetention(site: Site): boolean {
	if (!site.publicAccess) return true;
	const sections = site.publicSettings?.sections as Record<string, boolean> | undefined;
	return sections?.retention === true;
}

function authorizePublicEventSpec(site: Site, spec: RetentionEventSpec) {
	if (spec.kind === "pageview") {
		if (!canViewSection(site, "pages")) {
			throw new HttpError(403, "This report is not public");
		}
		if (spec.pathname && site.publicSettings?.hidePaths) {
			throw new HttpError(403, "Path filtering is not public");
		}
		return;
	}
	if (spec.kind === "event") {
		if (!canViewSection(site, "events") || spec.name === ERROR_EVENT_NAME || spec.name === WEB_VITALS_EVENT_NAME) {
			throw new HttpError(403, "This report is not public");
		}
	}
	if (spec.kind === "goal" && !canViewSection(site, "goals")) {
		throw new HttpError(403, "This report is not public");
	}
}

export function authorizePublicRetention(site: Site, req: ValidatedRetentionRequest) {
	if (!site.publicAccess) return;
	if (!canViewPublicRetention(site)) {
		throw new HttpError(403, "This report is not public");
	}
	for (const filter of req.filters) {
		if (!canFilterDimension(site, filter.dimension)) {
			throw new HttpError(403, "This filter is not public");
		}
	}
	authorizePublicEventSpec(site, req.cohortEvent);
	authorizePublicEventSpec(site, req.returnEvent);
}

function siteFor(
	db: ControlDatabase,
	principal: ReportPrincipal,
	siteId: string,
	allowPublic: boolean,
): Site {
	if (principal.kind === "grant") {
		const site = grantSite(db, principal, siteId);
		if (!site) throw new HttpError(404, "Site not found");
		return site;
	}
	if (allowPublic) return db.reportSite(principal.userId, siteId);
	if (!principal.userId) throw new HttpError(401, "Please sign in");
	return db.site(principal.userId, siteId);
}

export type RetentionService = {
	forRequest(signal: AbortSignal | undefined, onTiming?: (timing: AnalyticsTiming) => void): RetentionService;
	query(
		principal: ReportPrincipal,
		siteId: string,
		body: unknown,
		allowPublic?: boolean,
	): Promise<RetentionReport>;
};

export function createRetentionService({ db, analytics }: RetentionServiceDeps): RetentionService {
	const service: RetentionService = {
		forRequest(signal: AbortSignal | undefined, onTiming?: (timing: AnalyticsTiming) => void): RetentionService {
			if (!signal && !onTiming) return service;
			return createRetentionService({
				db,
				analytics: ((path, payload, options = {}) =>
					analytics(path, payload, {
						...options,
						...(signal ? { signal: options.signal ? AbortSignal.any([options.signal, signal]) : signal } : {}),
						...(onTiming ? { onTiming } : {}),
					})) as AnalyticsClient,
			});
		},

		async query(
			principal: ReportPrincipal,
			siteId: string,
			body: unknown,
			allowPublic = false,
		): Promise<RetentionReport> {
			const site = siteFor(db, principal, siteId, allowPublic);
			const input = object(body);

			// Saved segments expand after site authorization and before request validation,
			// matching ReportService so analytics only sees ordinary filters and limits apply.
			const expandedFilters = expandSegmentFilters(input.filters, (id) => {
				if (principal.kind !== "user" || !principal.userId || site.publicAccess) {
					throw new HttpError(
						404,
						"Segment not found or no longer available; remove it from the filters",
					);
				}
				return segmentFilters(db, principal.userId, site.id, id);
			});

			const req = validRetentionRequest(
				expandedFilters === input.filters ? input : { ...input, filters: expandedFilters },
			);

			authorizePublicRetention(site, req);

			const needsGoals =
				req.filters.some((f) => f.dimension === "goal") ||
				req.cohortEvent.kind === "goal" ||
				req.returnEvent.kind === "goal";

			let goalDefinitions: GoalDefinition[] | undefined;
			if (needsGoals) {
				goalDefinitions = siteGoals(db, site.id);
				if (
					req.filters.some(
						(f) =>
							f.dimension === "goal" &&
							f.values.some((id) => !goalDefinitions!.some((g) => g.id === id)),
					)
				) {
					throw new HttpError(404, "Goal not found or does not belong to this site");
				}
				if (req.cohortEvent.kind === "goal") {
					const cohortGoalId = req.cohortEvent.goalId;
					if (!goalDefinitions.some((g) => g.id === cohortGoalId)) {
						throw new HttpError(404, "Cohort goal not found or does not belong to this site");
					}
				}
				if (req.returnEvent.kind === "goal") {
					const returnGoalId = req.returnEvent.goalId;
					if (!goalDefinitions.some((g) => g.id === returnGoalId)) {
						throw new HttpError(404, "Return goal not found or does not belong to this site");
					}
				}
			}

			const identityMode = sitePreferences(db, site.id).visitorIdentity;

			const payload: RetentionAnalyticsPayload = {
				teamId: site.teamId,
				siteId: site.id,
				timezone: site.timezone,
				start: req.start,
				end: req.end,
				interval: req.interval,
				maxBuckets: req.maxBuckets,
				cohortEvent: req.cohortEvent,
				returnEvent: req.returnEvent,
				filters: req.filters,
				includeImported: req.includeImported,
				identityMode,
				...(goalDefinitions ? { goalDefinitions } : {}),
			};

			const report = (await analytics("/retention", payload)) as RetentionReport;
			return site.publicAccess
				? publicReportData(db, site, report, { report: "retention" })
				: report;
		},
	};

	return service;
}
