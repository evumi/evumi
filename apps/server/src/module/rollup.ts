import { Elysia } from "elysia";
import { parseJsonBody } from "../middleware/json-body";
import { authPlugin } from "../plugins/auth";
import type { ServerServices } from "../services";
import { attachServerTiming } from "../services/analytics";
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
    .post("/summaries", ({ user, params, body, request, set }) =>
      rollup.batchSummaries(user.id, params.teamId, body, request.signal, undefined, (timing) =>
        attachServerTiming(set.headers, timing),
      ),
    )
    .post("/rollup", ({ user, params, body, request, set }) =>
      rollup.teamRollup(user.id, params.teamId, body, request.signal, (timing) =>
        attachServerTiming(set.headers, timing),
      ),
    );
}
