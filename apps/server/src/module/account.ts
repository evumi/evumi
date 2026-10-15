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
        user: { id: who.id, name: who.name, email: who.email },
        teams,
        sites: teams.flatMap((t) => db.sites(who.id, t.id)),
      };
    })
    .post("/teams", async ({ user, body }) => {
      const who = user,
        input = object(body);
      return db.createTeam(who.id, string(input.name, "team name", 100));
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
