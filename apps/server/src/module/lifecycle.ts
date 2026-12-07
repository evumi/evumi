import { Elysia } from "elysia";
import { HttpError, object } from "@evumi/shared";
import { parseJsonBody } from "../middleware/json-body";
import { authPlugin } from "../plugins/auth";
import type { ServerServices } from "../services";
import {
  createSiteLifecycleService,
  type SiteLifecycleService,
} from "../services/site-lifecycle";

function downloadHeaders(
  filename: string,
  contentType: string,
  extra: Record<string, string> = {},
): Record<string, string> {
  return {
    "content-type": contentType,
    "content-disposition": `attachment; filename="${filename}"`,
    "cache-control": "private, no-store",
    "x-content-type-options": "nosniff",
    ...extra,
  };
}

export function lifecycleModule(
  services: ServerServices & { lifecycle?: SiteLifecycleService },
) {
  const lifecycle =
    services.lifecycle ??
    createSiteLifecycleService({
      db: services.db,
      analytics: services.analytics,
    });

  return new Elysia({
    name: "evumi-lifecycle",
    prefix: "/sites/:id",
    aot: false,
  })
    .use(authPlugin(services.auth))
    .guard({ auth: true })
    .onParse(parseJsonBody)
    .delete("", ({ user, params, body }) => {
      const input = object(body);
      return lifecycle.deleteSite(user.id, params.id, input.confirmDomain);
    })
    .get("/retention", ({ user, params, set }) => {
      set.headers["cache-control"] = "private, no-store";
      return lifecycle.getRetention(user.id, params.id);
    })
    .put("/retention", ({ user, params, body, set }) => {
      set.headers["cache-control"] = "private, no-store";
      const input = object(body);
      if (!Object.hasOwn(input, "retentionDays")) {
        throw new HttpError(400, "retentionDays is required");
      }
      return lifecycle.updateRetention(user.id, params.id, input.retentionDays);
    })
    .post("/retention/run", ({ user, params, set }) => {
      set.headers["cache-control"] = "private, no-store";
      return lifecycle.runRetentionNow(user.id, params.id);
    })
    .get("/export/zip", async ({ user, params, request }) => {
      const sp = new URL(request.url).searchParams;
      const result = await lifecycle.exportSiteZip(user.id, params.id, {
        start: sp.get("start") ?? undefined,
        end: sp.get("end") ?? undefined,
      });
      return new Response(new Uint8Array(result.bytes), {
        headers: downloadHeaders(result.filename, result.contentType, {
          "x-export-files": String(result.files),
        }),
      });
    })
    .get("/export/events", async ({ user, params, request }) => {
      const sp = new URL(request.url).searchParams;
      const result = await lifecycle.exportRawEvents(
        user.id,
        params.id,
        {
          start: sp.get("start") ?? undefined,
          end: sp.get("end") ?? undefined,
          limit: sp.get("limit") ?? undefined,
        },
        sp.get("format") ?? "csv",
      );
      return new Response(result.content, {
        headers: downloadHeaders(result.filename, result.contentType, {
          "x-export-rows": String(result.rows),
          "x-export-truncated": String(result.truncated),
        }),
      });
    })
    .post("/export/breakdown", async ({ user, params, body }) => {
      const result = await lifecycle.exportFullBreakdown(
        user.id,
        params.id,
        body,
      );
      return new Response(result.content, {
        headers: downloadHeaders(result.filename, result.contentType, {
          "x-export-rows": String(result.rows),
          "x-export-truncated": String(result.truncated),
        }),
      });
    });
}
