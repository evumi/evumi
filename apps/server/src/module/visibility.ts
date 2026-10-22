import { Elysia } from "elysia";
import { HttpError, object } from "@evumi/shared";
import { authPlugin } from "../plugins/auth";
import { parseJsonBody } from "../middleware/json-body";
import type { ServerServices } from "../services";

export function visibilityModule({ db, auth, google }: ServerServices) {
  return new Elysia({ name: "evumi-visibility", aot: false })
    .use(authPlugin(auth))
    .onParse(parseJsonBody)
    .get("/public/sites", ({ set }) => {
      set.headers["cache-control"] = "private, no-store";
      return db.publicSites();
    })
    .get("/site-access/:domain", ({ params, readerId }) => {
      const site = db.resolveReportSite(params.domain);
      if (!site) throw new HttpError(404, "Site not found");
      return db.publicSiteView(db.reportSite(readerId, site.id));
    }, { optionalAuth: true })
    .get("/share-access/:slug", ({params, readerId}) => {
      const site = db.resolveSharedSite(params.slug);
      if (!site) throw new HttpError(404, "Site not found");
      return db.publicSiteView(db.reportSite(readerId, site.id));
    }, { optionalAuth: true })
    .get("/sites/:id/seo/status", ({ params, readerId }) =>
      google.reportStatus(readerId, params.id), { optionalAuth: true })
    .post("/sites/:id/seo", ({ params, readerId, body }) =>
      google.report(readerId, params.id, body, true), { optionalAuth: true })
    .post("/sites/:id/seo/overview", ({ params, readerId, body }) =>
      google.reportOverview(readerId, params.id, body, true), { optionalAuth: true })
    .post("/sites/:id/seo/queries", ({ params, readerId, body }) =>
      google.reportBreakdown(readerId, params.id, body, "query", true), { optionalAuth: true })
    .post("/sites/:id/seo/pages", ({ params, readerId, body }) =>
      google.reportBreakdown(readerId, params.id, body, "page", true), { optionalAuth: true })
    .post("/sites/:id/seo/countries", ({ params, readerId, body }) =>
      google.reportBreakdown(readerId, params.id, body, "country", true), { optionalAuth: true })
    .post("/sites/:id/seo/devices", ({ params, readerId, body }) =>
      google.reportBreakdown(readerId, params.id, body, "device", true), { optionalAuth: true })
    .post("/sites/:id/seo/search-appearance", ({ params, readerId, body }) =>
      google.reportBreakdown(readerId, params.id, body, "searchAppearance", true), { optionalAuth: true })
    .put("/sites/:id/settings/visibility", ({ params, user, body }) =>
      db.setSiteVisibility(user.id, params.id, object(body).isPublic, object(body).publicSettings, object(body).isListed), { auth: true });
}
