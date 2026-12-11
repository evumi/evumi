import { Elysia } from "elysia";
import { setTeamAiEnabled, teamAiSettings } from "@evumi/db";
import { aiStatus } from "@evumi/shared/ai";
import { createJsonBodyParser } from "../middleware/json-body";
import { authPlugin } from "../plugins/auth";
import type { ServerServices } from "../services";
import { ASK_LIMITS, AskLimitError, AskService } from "../services/ai/ask";

/**
 * The in-app assistant. Session members only: there is no public-share or API-key route here,
 * and every request re-checks site access and the team's setting. The server keeps no thread.
 */
export function askModule(services: ServerServices) {
  const { auth, db } = services;
  const ask = new AskService(services, services.ai);
  return new Elysia({ name: "evumi-ask", aot: false })
    .use(authPlugin(auth))
    .onParse(createJsonBodyParser({ maxBytes: ASK_LIMITS.maxBodyBytes }))
    .guard({ auth: true })
    .get("/sites/:id/ask", ({ user, params }) => ask.status(user.id, params.id))
    .post("/sites/:id/ask", async ({ user, params, body, request }) => {
      try {
        return await ask.respond(user.id, params.id, body, request.signal);
      } catch (error) {
        if (!(error instanceof AskLimitError)) throw error;
        return Response.json({ error: error.message, code: error.code }, { status: 429, headers: { "retry-after": String(error.retryAfter), "cache-control": "no-store" } });
      }
    })
    .get("/teams/:teamId/ai", ({ user, params }) => ({ ...aiStatus(services.ai?.config), ...teamAiSettings(db, user.id, params.teamId) }))
    .put("/teams/:teamId/ai", ({ user, params, body }) => ({
      ...aiStatus(services.ai?.config),
      ...setTeamAiEnabled(db, user.id, params.teamId, (body as { enabled?: unknown } | undefined)?.enabled),
    }));
}
