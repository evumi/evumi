import { Elysia } from "elysia";
import type { HttpError } from "@evumi/shared";
import { parseJsonBody } from "../middleware/json-body";
import { authPlugin } from "../plugins/auth";
import type { ServerServices } from "../services";
import { ShareLinkService } from "../services/share-links";

export function shareLinksModule(services: ServerServices) {
  const { db, auth, analytics, config, getPeer } = services;
  const shareLinks = new ShareLinkService({
    db,
    analytics,
    authSecret: config.authSecret,
    appUrl: config.appUrl,
    trustProxy: config.trustProxy,
    getPeer,
  });

  const adminRoutes = new Elysia({
    name: "evumi-share-links-admin",
    prefix: "/sites/:id/share-links",
    aot: false,
  })
    .use(authPlugin(auth))
    .onParse(parseJsonBody)
    .guard({ auth: true })
    .get("", ({ user, params }) => shareLinks.list(user.id, params.id))
    .post("", ({ user, params, body }) =>
      shareLinks.create(user.id, params.id, body),
    )
    .delete("/:linkId", ({ user, params }) =>
      shareLinks.revoke(user.id, params.id, params.linkId),
    );

  const publicRoutes = new Elysia({
    name: "evumi-share-links-public",
    prefix: "/share-links",
    aot: false,
  })
    .onParse(parseJsonBody)
    .onBeforeHandle(({ set }) => {
      set.headers["cache-control"] = "private, no-store";
    })
    .get("/:slug", ({ params, request }) =>
      shareLinks.getAccess(params.slug, request),
    )
    .post("/:slug/unlock", async ({ params, request, body, set }) => {
      try {
        const result = await shareLinks.unlock(params.slug, request, body);
        if (result.setCookie) set.headers["set-cookie"] = result.setCookie;
        return { unlocked: result.unlocked };
      } catch (error) {
        const retryAfter = (error as HttpError & { retryAfter?: number })
          ?.retryAfter;
        if (retryAfter) set.headers["retry-after"] = String(retryAfter);
        throw error;
      }
    })
    .post("/:slug/reports/overview", ({ params, request, body }) =>
      shareLinks.overviewCard(params.slug, request, body, request.signal),
    )
    .post("/:slug/reports/metrics", ({ params, request, body }) =>
      shareLinks.overviewMetrics(params.slug, request, body, request.signal),
    )
    .post("/:slug/reports/current-visitors", ({ params, request, body }) =>
      shareLinks.currentVisitors(params.slug, request, body ?? {}, request.signal),
    )
    .post(
      "/:slug/reports/breakdown/:dimension",
      ({ params, request, body }) =>
        shareLinks.breakdown(
          params.slug,
          request,
          params.dimension,
          body,
          request.signal,
        ),
    );

  return new Elysia({ name: "evumi-share-links", aot: false })
    .use(adminRoutes)
    .use(publicRoutes);
}
