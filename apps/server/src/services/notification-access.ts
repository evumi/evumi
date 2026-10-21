import type { ControlDatabase } from "@evumi/db";
import {
  HttpError,
  notificationScopes,
  type NotificationScope,
} from "@evumi/shared";

export type NotificationActor = {
  userId: string;
  clientId?: string;
  scopes?: string[];
  grantId?: string;
};
export type TeamMcpGrant = {
  id: string;
  teamId: string;
  userId: string;
  clientId: string;
  siteIds: string[];
  channelIds: string[] | "*";
  scopes: string[];
  authorizedAt: number;
  expiresAt: number;
  revokedAt: number | null;
  lastUsedAt: number | null;
};
const projection =
  "id,team_id teamId,user_id userId,client_id clientId,site_ids siteIds,channel_ids channelIds,scopes,authorized_at authorizedAt,expires_at expiresAt,revoked_at revokedAt,last_used_at lastUsedAt";
export function teamGrant(
  db: ControlDatabase,
  actor: NotificationActor,
  teamId: string,
): TeamMcpGrant {
  const raw = db.sqlite
    .query<
      any,
      [string, string, string]
    >(`SELECT ${projection} FROM team_mcp_grants WHERE team_id=? AND user_id=? AND client_id=?`)
    .get(teamId, actor.userId, actor.clientId!);
  if (
    !raw ||
    raw.revokedAt ||
    raw.expiresAt <= Date.now() ||
    (actor.grantId && actor.grantId !== raw.id)
  )
    throw new HttpError(
      403,
      "Team notification authorization is missing or expired",
    );
  const global = db.sqlite
    .query<
      { revoked_at: number | null; site_ids: string },
      [string, string]
    >("SELECT revoked_at,site_ids FROM mcp_grants WHERE user_id=? AND client_id=?")
    .get(actor.userId, actor.clientId!);
  if (!global || global.revoked_at)
    throw new HttpError(403, "MCP connection was revoked");
  return {
    ...raw,
    siteIds: JSON.parse(raw.siteIds).filter((id: string) =>
      JSON.parse(global.site_ids).includes(id),
    ),
    channelIds: JSON.parse(raw.channelIds),
    scopes: JSON.parse(raw.scopes),
  };
}
export function authorizeNotification(
  db: ControlDatabase,
  actor: NotificationActor,
  teamId: string,
  scopes: (NotificationScope | "analytics:read")[],
  siteIds: string[] = [],
  channelIds: string[] = [],
  creatingChannel = false,
) {
  db.requireTeamAdmin(actor.userId, teamId);
  for (const id of siteIds)
    if (db.site(actor.userId, id).teamId !== teamId)
      throw new HttpError(404, "Site not found");
  if (!actor.clientId) return null;
  const grant = teamGrant(db, actor, teamId);
  if (
    scopes.some(
      (scope) =>
        !grant.scopes.includes(scope) || !actor.scopes?.includes(scope),
    )
  )
    throw new HttpError(
      403,
      "This operation requires additional notification permissions",
    );
  if (
    siteIds.some((id) => !grant.siteIds.includes(id)) ||
    (creatingChannel && grant.channelIds !== "*") ||
    (grant.channelIds !== "*" &&
      channelIds.some((id) => !grant.channelIds.includes(id)))
  )
    throw new HttpError(403, "Resource is outside this connection's grant");
  db.sqlite
    .query("UPDATE team_mcp_grants SET last_used_at=? WHERE id=?")
    .run(Date.now(), grant.id);
  return grant;
}
export function scheduledActor(
  db: ControlDatabase,
  userId: string,
  grantId: string | null,
): NotificationActor {
  if (!grantId) return { userId };
  const grant = db.sqlite
    .query<
      { clientId: string; scopes: string },
      [string, string, number]
    >("SELECT client_id clientId,scopes FROM team_mcp_grants WHERE id=? AND user_id=? AND revoked_at IS NULL AND expires_at>?")
    .get(grantId, userId, Date.now());
  if (!grant)
    throw new HttpError(403, "Schedule authorization is missing or expired");
  return {
    userId,
    clientId: grant.clientId,
    scopes: JSON.parse(grant.scopes),
    grantId,
  };
}
export function listTeamGrants(
  db: ControlDatabase,
  userId: string,
  teamId: string,
  options: {
    search?: string;
    limit?: number;
    offset?: number;
    direction?: string;
    sort?: string;
  } = {},
) {
  db.requireTeamAdmin(userId, teamId);
  const limit = Number(options.limit ?? 25),
    offset = Number(options.offset ?? 0),
    search = options.search ?? "";
  if (
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 100 ||
    !Number.isInteger(offset) ||
    offset < 0 ||
    offset > 100000 ||
    search.length > 200
  )
    throw new HttpError(400, "Invalid list query");
  const sorts: Record<string, string> = {
    name: "c.name",
    createdAt: "g.authorized_at",
    expiresAt: "g.expires_at",
    lastUsedAt: "g.last_used_at",
  };
  const sort = sorts[options.sort ?? "createdAt"];
  if (
    !sort ||
    (options.direction !== undefined &&
      !["asc", "desc"].includes(options.direction))
  )
    throw new HttpError(400, "Invalid list ordering");
  const where =
    "g.team_id=? AND (coalesce(c.name,'') LIKE ? ESCAPE '\\' OR u.name LIKE ? ESCAPE '\\')";
  const pattern = "%" + search.replace(/[\\%_]/g, "\\$&") + "%",
    params = [teamId, pattern, pattern];
  const from =
    "team_mcp_grants g JOIN oauthClient c ON c.clientId=g.client_id JOIN user u ON u.id=g.user_id";
  const total = db.sqlite
    .query<
      { n: number },
      string[]
    >(`SELECT count(*) n FROM ${from} WHERE ${where}`)
    .get(...params)!.n;
  const rows = db.sqlite
    .query<
      any,
      any[]
    >(`SELECT g.*,c.name clientName,u.name grantorName FROM ${from} WHERE ${where} ORDER BY ${sort} ${options.direction === "asc" ? "ASC" : "DESC"},g.id LIMIT ? OFFSET ?`)
    .all(...params, limit, offset);
  return {
    total,
    limit,
    offset,
    rows: rows.map((row) => ({
      id: row.id,
      teamId,
      userId: row.user_id,
      clientId: row.client_id,
      clientName: row.clientName ?? row.client_id,
      grantorName: row.grantorName,
      siteIds: JSON.parse(row.site_ids),
      channelIds: JSON.parse(row.channel_ids),
      scopes: JSON.parse(row.scopes),
      authorizedAt: row.authorized_at,
      expiresAt: row.expires_at,
      revokedAt: row.revoked_at,
      lastUsedAt: row.last_used_at,
      sites: JSON.parse(row.site_ids).map((id: string) => ({
        id,
        name:
          db.sqlite
            .query<
              { domain: string },
              [string, string]
            >("SELECT domain FROM sites WHERE id=? AND team_id=?")
            .get(id, teamId)?.domain ?? id,
      })),
      channels:
        JSON.parse(row.channel_ids) === "*"
          ? "*"
          : JSON.parse(row.channel_ids).map((id: string) => ({
              id,
              name:
                db.sqlite
                  .query<
                    { name: string },
                    [string, string]
                  >("SELECT name FROM notification_channels WHERE id=? AND team_id=?")
                  .get(id, teamId)?.name ?? id,
            })),
    })),
  };
}
export function revokeTeamGrant(
  db: ControlDatabase,
  userId: string,
  teamId: string,
  grantId: string,
) {
  db.requireTeamAdmin(userId, teamId);
  return db.sqlite.transaction(() => {
    if (
      !db.sqlite
        .query(
          "UPDATE team_mcp_grants SET revoked_at=? WHERE id=? AND team_id=? AND revoked_at IS NULL",
        )
        .run(Date.now(), grantId, teamId).changes
    )
      throw new HttpError(404, "Grant not found");
    db.sqlite
      .query(
        "UPDATE notification_rules SET status='paused',last_state='authorization_revoked',next_run_at=NULL,version=version+1 WHERE grant_id=? AND status='active'",
      )
      .run(grantId);
    db.sqlite
      .query(
        "UPDATE notification_deliveries SET status='skipped',error_code='authorization_revoked',updated_at=? WHERE status IN ('queued','retrying') AND run_id IN (SELECT id FROM notification_runs WHERE grant_id=?)",
      )
      .run(Date.now(), grantId);
    db.sqlite
      .query("INSERT INTO notification_audit VALUES (?,?,?,?,?,?,?)")
      .run(
        crypto.randomUUID(),
        teamId,
        userId,
        null,
        "grant.revoked",
        grantId,
        Date.now(),
      );
    return {
      revoked: true,
      inFlight: "Already in-flight provider requests cannot be recalled",
    };
  })();
}
export function revokeConnectionNotificationGrants(
  db: ControlDatabase, userId: string, clientId: string,
  reason = "authorization_revoked",
) {
  db.sqlite.transaction(() => {
    const now = Date.now();
    db.sqlite.query("UPDATE notification_rules SET status='paused',next_run_at=NULL,last_state=?,version=version+1 WHERE status='active' AND grant_id IN (SELECT id FROM team_mcp_grants WHERE user_id=? AND client_id=?)").run(reason, userId, clientId);
    db.sqlite.query("UPDATE notification_deliveries SET status='skipped',error_code=?,updated_at=? WHERE status IN ('queued','retrying') AND run_id IN (SELECT id FROM notification_runs WHERE grant_id IN (SELECT id FROM team_mcp_grants WHERE user_id=? AND client_id=?))").run(reason, now, userId, clientId);
    db.sqlite.query("UPDATE team_mcp_grants SET revoked_at=? WHERE user_id=? AND client_id=?").run(now, userId, clientId);
  })();
}
export function saveConsentTeamGrants(
  db: ControlDatabase,
  userId: string,
  clientId: string,
  scopes: string[],
  siteIds: string[],
  value: unknown,
  dryRun = false,
) {
  if (!scopes.some((s) => notificationScopes.includes(s as NotificationScope))) {
    if (!dryRun) revokeConnectionNotificationGrants(db, userId, clientId, "reauthorization_required");
    return;
  }
  if (!Array.isArray(value) || !value.length || value.length > 20)
    throw new HttpError(400, "Select teams for notification authorization");
  const ids = new Set<string>();
  const grants = value.map((raw) => {
    if (!raw || typeof raw.teamId !== "string" || ids.has(raw.teamId))
      throw new HttpError(400, "Invalid team authorization");
    ids.add(raw.teamId);
    db.requireTeamAdmin(userId, raw.teamId);
    const sites = siteIds.filter(
      (id) => db.site(userId, id).teamId === raw.teamId,
    );
    if (!sites.length)
      throw new HttpError(
        400,
        "Select at least one site for each notification team",
      );
    const channels = raw.channelIds;
    if (
      channels !== "*" &&
      (!Array.isArray(channels) ||
        channels.length > 100 ||
        channels.some(
          (id: unknown) =>
            typeof id !== "string" ||
            !db.sqlite
              .query(
                "SELECT 1 FROM notification_channels WHERE id=? AND team_id=? AND status!='archived'",
              )
              .get(id, raw.teamId),
        ))
    )
      throw new HttpError(400, "Invalid channel authorization");
    return { teamId: raw.teamId, sites, channels };
  });
  if (dryRun) return;
  // Re-consent replaces authorization scope; old scheduled work must not resume implicitly.
  const now = Date.now();
  revokeConnectionNotificationGrants(db, userId, clientId, "reauthorization_required");
  for (const g of grants) {
    db.sqlite
      .query(
        "INSERT INTO team_mcp_grants(id,team_id,user_id,client_id,site_ids,channel_ids,scopes,authorized_at,expires_at) VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(team_id,user_id,client_id) DO UPDATE SET site_ids=excluded.site_ids,channel_ids=excluded.channel_ids,scopes=excluded.scopes,authorized_at=excluded.authorized_at,expires_at=excluded.expires_at,revoked_at=NULL",
      )
      .run(
        crypto.randomUUID(),
        g.teamId,
        userId,
        clientId,
        JSON.stringify(g.sites),
        JSON.stringify(g.channels),
        JSON.stringify(scopes.filter((s) => s !== "offline_access")),
        now,
        now + 30 * 86400000,
      );
  }
}
