import { parseJsonBody } from "../middleware/json-body";
import { Elysia } from "elysia";
import type { ServerServices } from "../services";
import { authPlugin } from "../plugins/auth";
import { integrationSkill } from "../services/integration-skill";
import { SiteMemberService } from "../services/members";
import {
  propertyKeys,
  sitePreferences,
  updateGeneral,
  savePreferences,
  siteMembers,
} from "@evumi/db";
export function settingsModule(services: ServerServices) {
  const { db, analytics, auth } = services;
  const members = new SiteMemberService(services);
  return new Elysia({
    name: "evumi-settings",
    prefix: "/sites/:id/settings",
    aot: false,
  })
    .use(authPlugin(auth))
    .guard({ auth: true })
    .onBeforeHandle(({ user, params }) => { db.site(user.id, params.id, true); })
    .onParse(parseJsonBody)
    .get("", async ({ user, params }) => {
      const who = user,
        site = db.site(who.id, params.id);
      return {
        site: db.reportSite(who.id, site.id),
        preferences: sitePreferences(db, site.id),
        canManage: ["owner", "admin"].includes(
          db.teamRole(who.id, site.teamId),
        ),
        aliases: db.sqlite
          .query(
            "SELECT domain FROM site_domains WHERE site_id=? AND domain!=?",
          )
          .all(site.id, site.domain),
        demo: db.sqlite
          .query(
            "SELECT dataset,event_count eventCount FROM demo_datasets WHERE site_id=?",
          )
          .get(site.id),
      };
    })
    .get("/integration-skill", ({ user, params, set }) => {
      set.headers["cache-control"] = "private, no-store";
      return integrationSkill(db, user.id, params.id, services.config.appUrl);
    })
    .get("/integration-skill/download", ({ user, params }) => {
      const skill = integrationSkill(db, user.id, params.id, services.config.appUrl);
      return new Response(skill.markdown, { headers: {
        "content-type": "text/markdown; charset=utf-8",
        "content-disposition": 'attachment; filename="SKILL.md"',
        "cache-control": "private, no-store",
        "x-content-type-options": "nosniff",
      } });
    })
    .put("/general", async ({ user, params, body }) =>
      updateGeneral(db, user.id, params.id, body),
    )
    .put("/details", ({ user, params, body }) => db.sqlite.transaction(() => {
      const site = updateGeneral(db, user.id, params.id, body);
      const preferences = savePreferences(db, user.id, params.id, body);
      return { site, preferences };
    })())
    .put("/preferences", async ({ user, params, body }) =>
      savePreferences(db, user.id, params.id, body),
    )
    .get("/properties", async ({ user, params }) => {
      const who = user,
        site = db.site(who.id, params.id);
      return propertyKeys(
        db,
        site.id,
        (await analytics("/properties", {
          siteId: site.id,
          teamId: site.teamId,
          timezone: site.timezone,
          start: 0,
          end: Date.now(),
        })) as string[],
        true,
      );
    })
    .get("/people", async ({ user, params }) =>
      siteMembers(db, user.id, params.id),
    )
    .post("/people", async ({ user, params, body }) =>
      members.save(user.id, params.id, body),
    )
    .delete("/people/:userId", async ({ user, params, request }) =>
      members.remove(user.id, params.id, params.userId, request.headers),
    );
}
