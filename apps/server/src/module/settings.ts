import { parseJsonBody } from "../middleware/json-body";
import { Elysia } from "elysia";
import type { ServerServices } from "../services";
import { authPlugin } from "../plugins/auth";
import {
  propertyKeys,
  sitePreferences,
  updateGeneral,
  savePreferences,
  siteMembers,
  saveSiteMember,
  removeSiteMember,
} from "@evumi/db";
export function settingsModule(services: ServerServices) {
  const { db, analytics, auth } = services;
  return new Elysia({
    name: "evumi-settings",
    prefix: "/sites/:id/settings",
    aot: false,
  })
    .use(authPlugin(auth))
    .guard({ auth: true })
    .onParse(parseJsonBody)
    .get("", async ({ user, params }) => {
      const who = user,
        site = db.site(who.id, params.id);
      return {
        site,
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
    .put("/general", async ({ user, params, body }) =>
      updateGeneral(db, user.id, params.id, body),
    )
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
      saveSiteMember(db, user.id, params.id, body),
    )
    .delete("/people/:userId", async ({ user, params }) =>
      removeSiteMember(db, user.id, params.id, params.userId),
    );
}
