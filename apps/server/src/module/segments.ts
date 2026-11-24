import { Elysia } from "elysia";
import { createSegment, deleteSegment, listSegments, updateSegment } from "@evumi/db";
import { parseJsonBody } from "../middleware/json-body";
import { authPlugin } from "../plugins/auth";
import type { ServerServices } from "../services";

/** Saved segments for site members. Public share pages and Explore never list or apply them. */
export function segmentsModule({ db, auth }: ServerServices) {
  return new Elysia({ name: "evumi-segments", prefix: "/sites/:id/segments", aot: false })
    .use(authPlugin(auth))
    .onParse(parseJsonBody)
    .guard({ auth: true })
    .get("", ({ user, params }) => listSegments(db, user.id, params.id))
    .post("", ({ user, params, body }) => createSegment(db, user.id, params.id, body))
    .put("/:segmentId", ({ user, params, body }) => updateSegment(db, user.id, params.id, params.segmentId, body))
    .delete("/:segmentId", ({ user, params }) => deleteSegment(db, user.id, params.id, params.segmentId));
}
