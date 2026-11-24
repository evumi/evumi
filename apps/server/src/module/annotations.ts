import { Elysia } from "elysia";
import { createAnnotation, deleteAnnotation, listAnnotations, updateAnnotation } from "@evumi/db";
import { parseJsonBody } from "../middleware/json-body";
import { authPlugin } from "../plugins/auth";
import type { ServerServices } from "../services";

/**
 * Chart annotations for site members and site guests. Public share pages and Explore never list
 * them; only site editors add, change or delete them.
 */
export function annotationsModule({ db, auth }: ServerServices) {
  return new Elysia({ name: "evumi-annotations", prefix: "/sites/:id/annotations", aot: false })
    .use(authPlugin(auth))
    .onParse(parseJsonBody)
    .guard({ auth: true })
    .get("", ({ user, params, query }) => listAnnotations(db, user.id, params.id, query))
    .post("", ({ user, params, body }) => createAnnotation(db, { kind: "user", userId: user.id }, params.id, body))
    .put("/:annotationId", ({ user, params, body }) => updateAnnotation(db, { kind: "user", userId: user.id }, params.id, params.annotationId, body))
    .delete("/:annotationId", ({ user, params }) => deleteAnnotation(db, { kind: "user", userId: user.id }, params.id, params.annotationId));
}
