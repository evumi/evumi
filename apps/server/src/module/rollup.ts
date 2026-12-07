import { Elysia } from "elysia";
import { parseJsonBody } from "../middleware/json-body";
import { authPlugin } from "../plugins/auth";
import type { ServerServices } from "../services";
import { RollupService } from "../services/rollup";

export function rollupModule({ db, auth, analytics }: ServerServices) {
  const rollup = new RollupService(db, analytics);
  return new Elysia({
    name: "evumi-rollup",
    prefix: "/teams/:teamId",
    aot: false,
  })
    .use(authPlugin(auth))
    .onParse(parseJsonBody)
    .guard({ auth: true })
    .post("/summaries", ({ user, params, body, request }) =>
      rollup.batchSummaries(user.id, params.teamId, body, request.signal),
    )
    .post("/rollup", ({ user, params, body, request }) =>
      rollup.teamRollup(user.id, params.teamId, body, request.signal),
    );
}
