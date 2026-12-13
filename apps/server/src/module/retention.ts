import { Elysia } from "elysia";
import { parseJsonBody } from "../middleware/json-body";
import { authPlugin } from "../plugins/auth";
import type { ServerServices } from "../services";
import { attachServerTiming } from "../services/analytics";
import { userPrincipal } from "../services/report-principal";
import {
	canViewPublicRetention,
	createRetentionService,
	type RetentionService,
} from "../services/retention";

export { canViewPublicRetention };

/**
 * Helper for public-sharing retention queries when retention is explicitly enabled
 * in a site's public sharing settings (`site.publicSettings.sections.retention === true`).
 */
export function queryPublicRetention(
	service: RetentionService,
	readerId: string | null,
	siteId: string,
	body: unknown,
) {
	return service.query(userPrincipal(readerId), siteId, body, true);
}

/**
 * Cohort retention HTTP routes.
 * Exposes `POST /sites/:id/reports/retention` for authenticated site members, and
 * supports public-share viewers when retention is explicitly enabled on the site.
 */
export function retentionModule(
	{ auth, db, analytics }: Pick<ServerServices, "auth" | "db" | "analytics">,
	options: { allowPublic?: boolean } = {},
) {
	const allowPublic = options.allowPublic ?? true;
	const retention = createRetentionService({ db, analytics });
	return new Elysia({ name: "evumi-retention", prefix: "/sites/:id", aot: false })
		.use(authPlugin(auth))
		.guard({ optionalAuth: true })
		.onParse(parseJsonBody)
		.derive(({ request, set }) => ({
			retention: retention.forRequest(request.signal, (timing) =>
				attachServerTiming(set.headers, timing),
			),
		}))
		.post("/reports/retention", ({ readerId, params, body, retention: svc }) =>
			svc.query(userPrincipal(readerId), params.id, body, allowPublic),
		);
}
