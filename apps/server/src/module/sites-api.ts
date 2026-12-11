import { createHmac, timingSafeEqual } from "node:crypto";
import { Elysia } from "elysia";
import {
  authenticateApiKey,
  apiKeySite,
  configureProperty,
  createAnnotation,
  deleteAnnotation,
  deleteGoal,
  deleteSiteControl,
  siteAnnotations,
  updateAnnotation,
  propertyKeys,
  saveGoal,
  siteGoals,
  updateGeneral,
  type ApiAccess,
  type ControlDatabase,
} from "@evumi/db";
import {
  HttpError,
  goalSignature,
  object,
  string,
  validGoal,
  validTimezone,
  type Annotation,
  type GoalDefinition,
  type Site,
} from "@evumi/shared";
import { createJsonBodyParser } from "../middleware/json-body";
import { findOrCreateNamedShareLink } from "../../../../packages/db/src/share-links";

type SetHeaders = { headers: Record<string, unknown> };
type Query = Record<string, string>;
type QueryRow = { cursor: string; [key: string]: unknown };
type Source = {
  from: string;
  select: string;
  id: string;
  where: string;
  bindings: string[];
};

/** SQL fragments are exclusively constants from this module. Cursors never become SQL. */
class CursorPages {
  constructor(
    private db: ControlDatabase,
    private secret: string,
  ) {}
  private sign(body: string) {
    return createHmac("sha256", this.secret)
      .update("mizu-sites-cursor-v1\0" + body)
      .digest("base64url");
  }
  read(source: Source, query: Query, scope: string) {
    const limit = query.limit === undefined ? 100 : Number(query.limit);
    if (
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 100 ||
      (query.limit !== undefined && !/^\d+$/.test(query.limit))
    )
      throw new HttpError(400, "limit must be between 1 and 100");
    if (query.after !== undefined && query.before !== undefined)
      throw new HttpError(400, "Use either after or before");
    const direction = query.before !== undefined ? "before" : "after",
      token = query[direction];
    let boundary: string | undefined;
    if (token !== undefined) {
      try {
        if (token.length > 4096) throw new Error();
        const [body, signature, ...rest] = token.split(".");
        if (!body || !signature || rest.length) throw new Error();
        const expected = Buffer.from(this.sign(body)),
          actual = Buffer.from(signature);
        if (
          actual.length !== expected.length ||
          !timingSafeEqual(actual, expected)
        )
          throw new Error();
        const data = JSON.parse(
          Buffer.from(body, "base64url").toString("utf8"),
        );
        if (
          data.scope !== scope ||
          data.limit !== limit ||
          typeof data.id !== "string" ||
          data.id.length > 500
        )
          throw new Error();
        boundary = data.id;
      } catch {
        throw new HttpError(
          400,
          "Invalid cursor for this resource or page size",
        );
      }
    }
    const cursor = (id: string) => {
      const body = Buffer.from(JSON.stringify({ scope, limit, id })).toString(
        "base64url",
      );
      return body + "." + this.sign(body);
    };
    const reverse = direction === "before";
    const rows = this.db.sqlite
      .query<
        QueryRow,
        any[]
      >(`SELECT ${source.select},${source.id} cursor FROM ${source.from} WHERE ${source.where}${boundary !== undefined ? ` AND ${source.id} ${reverse ? "<" : ">"} ?` : ""} ORDER BY ${source.id} ${reverse ? "DESC" : "ASC"} LIMIT ?`)
      .all(
        ...source.bindings,
        ...(boundary !== undefined ? [boundary] : []),
        limit,
      );
    if (reverse) rows.reverse();
    const has = (id: string, op: "<" | ">") =>
      !!this.db.sqlite
        .query(
          `SELECT 1 FROM ${source.from} WHERE ${source.where} AND ${source.id} ${op} ? LIMIT 1`,
        )
        .get(...source.bindings, id);
    const first = rows[0]?.cursor,
      last = rows.at(-1)?.cursor;
    return {
      rows: rows.map(({ cursor, ...row }) => row),
      meta: {
        before: first !== undefined && has(first, "<") ? cursor(first) : null,
        after: last !== undefined && has(last, ">") ? cursor(last) : null,
        limit,
      },
    };
  }
}

const publicGoal = (g: GoalDefinition) => ({
  id: g.id,
  goal_type: g.kind,
  display_name: g.name,
  event_name: g.kind === "event" ? g.value : null,
  page_path: g.kind === "page" ? g.value : null,
  custom_props: g.customProps || {},
  ...(g.scrollThreshold !== undefined
    ? { scroll_threshold: g.scrollThreshold }
    : {}),
  ...(g.currency !== undefined ? { currency: g.currency } : {}),
});
const publicAnnotation = (a: Annotation) => ({
  id: a.id,
  timestamp: a.timestamp,
  text: a.text,
  source: a.source,
  created_by: a.creator,
  created_at: a.createdAt,
  updated_at: a.updatedAt,
});
function query(request: Request): Query {
  const params = new URL(request.url).searchParams;
  if (new Set(params.keys()).size !== Array.from(params.keys()).length)
    throw new HttpError(400, "Repeated query parameters are not supported");
  return Object.fromEntries(params);
}
function fields(input: Record<string, unknown>, allowed: string[]) {
  if (input.tracker_script_configuration !== undefined)
    throw new HttpError(
      422,
      "Tracker configuration through the Sites API is not implemented yet; use site installation settings",
    );
  if (Object.keys(input).some((k) => !allowed.includes(k)))
    throw new HttpError(400, "Unsupported request field");
}
function propertyPath(value: string) {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new HttpError(400, "Invalid property path encoding");
  }
}

export function sitesApiModule(
  db: ControlDatabase,
  secret: string,
  observedProperties: (site: Site) => Promise<string[]>,
  deleteSite?: (site: Site) => Promise<{ deleted: boolean }>,
  appUrl?: string,
) {
  const pages = new CursorPages(db, secret);
  function access(request: Request, set: SetHeaders, write = false) {
    set.headers["cache-control"] = "no-store";
    const key = authenticateApiKey(db, request.headers.get("authorization"));
    set.headers["x-ratelimit-limit"] = "600";
    set.headers["x-ratelimit-remaining"] = String(key.remaining);
    set.headers["x-ratelimit-reset"] = String(Math.ceil(key.resetAt / 1000));
    if (write && key.kind !== "sites")
      throw new HttpError(403, "A Sites API management key is required");
    return key;
  }
  function team(key: ApiAccess, value: unknown) {
    if (value !== undefined && value !== key.teamId)
      throw new HttpError(404, "Team not found");
  }
  // A key acts for the member who issued it but does not sign in: the issuer's role is checked,
  // and the team's two-factor requirement (a sign-in policy) is not applied; see asMachine.
  function owner(key: ApiAccess) {
    if (db.membershipRole(key.userId, key.teamId) !== "owner")
      throw new HttpError(403, "Team owner access required");
  }
  function siteScope(key: ApiAccess) {
    return {
      where: `s.team_id=?${key.siteIds ? " AND s.id IN (" + key.siteIds.map(() => "?").join(",") + ")" : ""}`,
      bindings: [key.teamId, ...(key.siteIds || [])],
    };
  }
  const keys = async (site: Site) =>
    propertyKeys(db, site.id, await observedProperties(site));
  const scope = (key: ApiAccess, resource: string) =>
    JSON.stringify([key.keyId, key.teamId, key.siteIds, resource]);
  const unavailable = (request: Request, set: SetHeaders) => {
    access(request, set, true);
    throw new HttpError(501, "This Sites API operation is not implemented yet");
  };
  return new Elysia({
    name: "evumi-sites-api",
    prefix: "/v1/sites",
    aot: false,
  })
    .onParse(
      createJsonBodyParser({
        invalidMessage: "Invalid JSON body",
        allowFormUrlEncoded: true,
      }),
    )
    .get("", ({ request, set }) => {
      const key = access(request, set),
        q = query(request);
      team(key, q.team_id);
      const page = pages.read(
        {
          from: "sites s",
          select: "s.domain,s.timezone",
          id: "s.id",
          ...siteScope(key),
        },
        q,
        scope(key, "sites"),
      );
      return { sites: page.rows, meta: page.meta };
    })
    .get("/teams", ({ request, set }) => {
      const key = access(request, set),
        q = query(request);
      team(key, q.team_id);
      const page = pages.read(
        {
          from: "teams t",
          select: "t.id,t.name",
          id: "t.id",
          where: "t.id=?",
          bindings: [key.teamId],
        },
        q,
        scope(key, "teams"),
      );
      return {
        teams: page.rows.map((t) => ({ ...t, api_available: true })),
        meta: page.meta,
      };
    })
    .post("", ({ request, body, set }) => {
      const key = access(request, set, true),
        input = object(body);
      fields(input, ["domain", "timezone", "team_id"]);
      team(key, input.team_id);
      if (key.siteIds)
        throw new HttpError(
          403,
          "Creating a site requires a key for the whole team",
        );
      const site = db.asMachine(() => db.createSite(
        key.userId,
        key.teamId,
        string(input.domain, "domain", 253),
        input.timezone === undefined
          ? "Etc/UTC"
          : validTimezone(input.timezone),
      ));
      return { domain: site.domain, timezone: site.timezone };
    })
    .get("/goals", ({ request, set }) => {
      const key = access(request, set),
        q = query(request),
        site = apiKeySite(db, key, q.site_id);
      const page = pages.read(
        {
          from: "goals g",
          select: "g.id,g.name,g.kind,g.value,g.rule",
          id: "g.id",
          where: "g.site_id=?",
          bindings: [site.id],
        },
        q,
        scope(key, "goals:" + site.id),
      );
      return {
        goals: page.rows.map((g) =>
          publicGoal({ ...g, ...JSON.parse(String(g.rule)) } as GoalDefinition),
        ),
        meta: page.meta,
      };
    })
    .put("/goals", ({ request, body, set }) => {
      const key = access(request, set, true),
        input = object(body);
      fields(input, [
        "site_id",
        "goal_type",
        "display_name",
        "event_name",
        "page_path",
        "custom_props",
        "currency",
        "scroll_threshold",
      ]);
      const site = apiKeySite(db, key, input.site_id),
        value = input.goal_type === "page" ? input.page_path : input.event_name;
      const scrollThreshold =
        typeof input.scroll_threshold === "string" &&
        /^\d+$/.test(input.scroll_threshold.trim())
          ? Number(input.scroll_threshold.trim())
          : input.scroll_threshold;
      const goal = validGoal({
        kind: input.goal_type,
        value,
        name:
          input.display_name ??
          (input.goal_type === "page"
            ? `Visit ${string(value, "page_path", 2000)}`
            : value),
        customProps: input.custom_props,
        ...(input.currency !== undefined ? { currency: input.currency } : {}),
        ...(scrollThreshold !== undefined ? { scrollThreshold } : {}),
      });
      return db.sqlite.transaction(() => {
        const existing = siteGoals(db, site.id).find(
          (g) => goalSignature(g) === goalSignature(goal),
        );
        return {
          domain: site.domain,
          ...publicGoal(existing || db.asMachine(() => saveGoal(db, key.userId, site.id, goal))),
        };
      })();
    })
    .delete("/goals/:goal_id", ({ request, body, params, set }) => {
      const key = access(request, set, true),
        input = object(body);
      fields(input, ["site_id"]);
      const site = apiKeySite(db, key, input.site_id);
      owner(key);
      return db.asMachine(() => deleteGoal(db, key.userId, site.id, params.goal_id));
    })
    .get("/custom-props", async ({ request, set }) => {
      const key = access(request, set),
        q = query(request),
        site = apiKeySite(db, key, q.site_id);
      return {
        custom_properties: (await keys(site)).map((property) => ({ property })),
      };
    })
    .put("/custom-props", ({ request, body, set }) => {
      const key = access(request, set, true),
        input = object(body);
      fields(input, ["site_id", "property"]);
      const site = apiKeySite(db, key, input.site_id);
      return db.asMachine(() => configureProperty(db, key.userId, site.id, input.property, true));
    })
    .delete("/custom-props/*", ({ request, body, params, set }) => {
      const key = access(request, set, true),
        input = object(body);
      fields(input, ["site_id"]);
      const site = apiKeySite(db, key, input.site_id);
      owner(key);
      return db.asMachine(() => configureProperty(
        db,
        key.userId,
        site.id,
        propertyPath(params["*"]),
        false,
      ));
    })
    .get("/guests", ({ request, set }) => {
      const key = access(request, set),
        q = query(request),
        site = apiKeySite(db, key, q.site_id);
      const page = pages.read(
        {
          from: "site_grants g JOIN user u ON u.id=g.user_id JOIN memberships m ON m.user_id=u.id",
          select: "u.email,g.role",
          id: "u.id",
          where: "g.site_id=? AND m.team_id=? AND m.role='guest'",
          bindings: [site.id, key.teamId],
        },
        q,
        scope(key, "guests:" + site.id),
      );
      return {
        guests: page.rows.map((row) => ({ ...row, status: "accepted" })),
        meta: page.meta,
      };
    })
    // Annotations are ordered by time (newest first), not by the opaque cursor order of other
    // resources; a site keeps at most 1000, so one request with limit=1000 returns all of them.
    .get("/annotations", ({ request, set }) => {
      const key = access(request, set),
        q = query(request),
        site = apiKeySite(db, key, q.site_id);
      const page = siteAnnotations(db, site.id, { start: q.start, end: q.end, limit: q.limit });
      return {
        annotations: page.annotations.map(publicAnnotation),
        meta: { has_more: page.hasMore },
      };
    })
    .post("/annotations", ({ request, body, set }) => {
      const key = access(request, set, true),
        input = object(body);
      fields(input, ["site_id", "text", "timestamp"]);
      const site = apiKeySite(db, key, input.site_id),
        { site_id: _, ...annotation } = input;
      return publicAnnotation(
        db.asMachine(() => createAnnotation(db, { kind: "apiKey", userId: key.userId, keyId: key.keyId }, site.id, annotation)),
      );
    })
    .put("/annotations/:annotation_id", ({ request, body, params, set }) => {
      const key = access(request, set, true),
        input = object(body);
      fields(input, ["site_id", "text", "timestamp"]);
      const site = apiKeySite(db, key, input.site_id),
        { site_id: _, ...changes } = input;
      return publicAnnotation(
        db.asMachine(() => updateAnnotation(db, { kind: "apiKey", userId: key.userId, keyId: key.keyId }, site.id, params.annotation_id, changes)),
      );
    })
    .delete("/annotations/:annotation_id", ({ request, body, params, set }) => {
      const key = access(request, set, true),
        input = body === undefined ? {} : object(body);
      fields(input, ["site_id"]);
      const site = apiKeySite(db, key, input.site_id ?? query(request).site_id);
      return db.asMachine(() => deleteAnnotation(db, { kind: "apiKey", userId: key.userId, keyId: key.keyId }, site.id, params.annotation_id));
    })
    .put("/shared-links", ({ request, body, set }) => {
      const key = access(request, set, true),
        input = object(body);
      fields(input, ["site_id", "name"]);
      const site = apiKeySite(db, key, input.site_id);
      const link = findOrCreateNamedShareLink(db, site.id, key.userId, input.name);
      const base = (appUrl || new URL(request.url).origin).replace(/\/+$/, "");
      return { name: link.name, url: `${base}/share/${link.slug}` };
    })
    .put("/guests", ({ request, set }) => unavailable(request, set))
    .delete("/guests/:email", ({ request, set }) => unavailable(request, set))
    .get("/:site_id", async ({ request, params, set }) => {
      const key = access(request, set),
        site = apiKeySite(db, key, params.site_id);
      return {
        domain: site.domain,
        timezone: site.timezone,
        custom_properties: await keys(site),
      };
    })
    .put("/:site_id", ({ request, body, params, set }) => {
      const key = access(request, set, true),
        input = object(body);
      fields(input, ["domain", "timezone"]);
      if (!Object.keys(input).length)
        throw new HttpError(400, "Provide domain or timezone");
      const site = apiKeySite(db, key, params.site_id),
        updated = db.asMachine(() => updateGeneral(db, key.userId, site.id, input));
      return { domain: updated.domain, timezone: updated.timezone };
    })
    .delete("/:site_id", async ({ request, params, set }) => {
      const key = access(request, set, true);
      owner(key);
      const site = apiKeySite(db, key, params.site_id);
      if (deleteSite) return await deleteSite(site);
      deleteSiteControl(db, site.id);
      return { deleted: true };
    });
}
