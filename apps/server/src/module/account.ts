import { isInstanceAdmin } from "@evumi/db";
import { parseJsonBody } from "../middleware/json-body";
import { Elysia } from "elysia";
import type { ServerServices } from "../services";
import { authPlugin } from "../plugins/auth";
import { object, string, validTimezone } from "@evumi/shared";
export function accountModule(services: ServerServices) {
  const { db, auth } = services;
  return new Elysia({ name: "evumi-account", prefix: "", aot: false })
    .use(authPlugin(auth))
    .guard({ auth: true })
    .onParse(parseJsonBody)
    .get("/me", async ({ user }) => {
      const who = user;
      const teams = db.teams(who.id);
      return {
        user: { id: who.id, name: who.name, email: who.email, image: who.image },
        teams,
        isAdmin: isInstanceAdmin(db,who.id),
        sites: teams.flatMap((t) => db.sites(who.id, t.id)),
      };
    })
    .get("/workspace", ({ user }) => {
      const teams = db.teams(user.id);
      return { teams, isAdmin:isInstanceAdmin(db,user.id), sites: teams.flatMap((team) => db.sites(user.id, team.id)) };
    })
    .get("/teams/by-slug/:slug", ({user, params}) => db.teamBySlug(user.id, params.slug))
    .post("/teams", async ({ request, body }) => {
      const input = object(body);
      const team = await auth.api.createOrganization({
        headers: request.headers,
        body: { name: string(input.name, "team name", 100), slug: `team-${crypto.randomUUID()}`, keepCurrentActiveOrganization: true },
      });
      return { id: team!.id, name: team!.name, role: "owner" };
    })
    .post("/sites", async ({ user, body }) => {
      const who = user,
        input = object(body);
      return db.createSite(
        who.id,
        string(input.teamId, "team"),
        string(input.domain, "domain", 253),
        validTimezone(input.timezone),
      );
    });
}
