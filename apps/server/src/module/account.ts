import { invitationTwoFactor, isInstanceAdmin, setTeamTwoFactorRequirement, teamSecurity, teamsRequiringTwoFactor } from "@evumi/db";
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
    // Every membership is listed, with `locked` on the teams whose two-factor requirement the
    // user has not met; sites come only from the teams the user can reach now.
    .get("/me", async ({ user }) => {
      const who = user;
      const teams = db.teams(who.id);
      return {
        user: { id: who.id, name: who.name, email: who.email, image: who.image },
        teams,
        isAdmin: isInstanceAdmin(db,who.id),
        sites: teams.flatMap((t) => t.locked ? [] : db.sites(who.id, t.id)),
      };
    })
    .get("/workspace", ({ user }) => {
      const teams = db.teams(user.id);
      return { teams, isAdmin:isInstanceAdmin(db,user.id), sites: teams.flatMap((team) => team.locked ? [] : db.sites(user.id, team.id)) };
    })
    // The teams that would refuse this account without two-factor authentication (Settings → Security).
    .get("/account/two-factor-teams", ({ user }) => ({ teams: teamsRequiringTwoFactor(db, user.id) }))
    // Shown to an invitee before they accept: joining a team that requires it means enrolling.
    .get("/invitations/:invitationId/two-factor", ({ user, params }) => invitationTwoFactor(db, user.id, params.invitationId))
    .get("/teams/:teamId/security", ({ user, params }) => teamSecurity(db, user.id, params.teamId))
    .put("/teams/:teamId/security", ({ user, params, body }) =>
      setTeamTwoFactorRequirement(db, user.id, params.teamId, object(body).requireTwoFactor))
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
