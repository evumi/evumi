import type { Site } from "@evumi/shared";
import type { ControlDatabase } from "./index";

export type IntegrationGrant = {
  id: string;
  teamId: string;
  clientId: string;
  siteIds: string[];
  siteHint: string | null;
  scopes: string[];
  approvedBy: string | null;
  approvedAt: number;
  revokedAt: number | null;
  lastUsedAt: number | null;
};

type GrantRow = {
  id: string;
  team_id: string;
  client_id: string;
  site_ids: string;
  site_hint: string | null;
  scopes: string;
  approved_by: string | null;
  approved_at: number;
  revoked_at: number | null;
  last_used_at: number | null;
};

const grantOf = (row: GrantRow): IntegrationGrant => ({
  id: row.id,
  teamId: row.team_id,
  clientId: row.client_id,
  siteIds: JSON.parse(row.site_ids),
  siteHint: row.site_hint,
  scopes: row.scopes.split(" "),
  approvedBy: row.approved_by,
  approvedAt: row.approved_at,
  revokedAt: row.revoked_at,
  lastUsedAt: row.last_used_at,
});

const siteSelect = "SELECT s.id, s.name, s.team_id teamId, s.domain, s.timezone, s.created_at createdAt FROM sites s";

export function integrationGrant(db: ControlDatabase, id: string): IntegrationGrant | null {
  const row = db.sqlite.query<GrantRow, [string]>("SELECT * FROM integration_grants WHERE id=?").get(id);
  return row ? grantOf(row) : null;
}

export function integrationGrantsForTeam(db: ControlDatabase, teamId: string) {
  return db.sqlite
    .query<GrantRow & { clientName: string | null; approverActive: number }, [string]>(
      `SELECT g.*, c.name clientName,
        (g.approved_by IS NOT NULL AND EXISTS(SELECT 1 FROM memberships m WHERE m.team_id=g.team_id AND m.user_id=g.approved_by)) approverActive
       FROM integration_grants g JOIN oauthClient c ON c.clientId=g.client_id
       WHERE g.team_id=? ORDER BY g.approved_at DESC`,
    )
    .all(teamId)
    .map((row) => ({ ...grantOf(row), clientName: row.clientName, approverActive: !!row.approverActive }));
}

export function upsertIntegrationGrant(
  db: ControlDatabase,
  input: { teamId: string; clientId: string; siteIds: string[]; siteHint: string; scopes: string[]; approvedBy: string; now: number },
): string {
  db.sqlite
    .query(
      `INSERT INTO integration_grants(id,team_id,client_id,site_ids,scopes,approved_by,approved_at,site_hint)
       VALUES (?,?,?,?,?,?,?,?)
       ON CONFLICT(team_id,client_id,site_hint) DO UPDATE SET site_ids=excluded.site_ids, scopes=excluded.scopes,
         approved_by=excluded.approved_by, approved_at=excluded.approved_at, site_hint=excluded.site_hint, revoked_at=NULL`,
    )
    .run(
      `ig_${crypto.randomUUID()}`,
      input.teamId,
      input.clientId,
      JSON.stringify(input.siteIds),
      input.scopes.join(" "),
      input.approvedBy,
      input.now,
      input.siteHint,
    );
  return db.sqlite
    .query<{ id: string }, [string, string, string]>(
      "SELECT id FROM integration_grants WHERE team_id=? AND client_id=? AND site_hint=?",
    )
    .get(input.teamId, input.clientId, input.siteHint)!.id;
}

export function setIntegrationGrantSites(db: ControlDatabase, id: string, siteIds: string[]) {
  db.sqlite.query("UPDATE integration_grants SET site_ids=? WHERE id=?").run(JSON.stringify(siteIds), id);
}

/** Revoking a grant also ends every token that was issued against it. */
export function revokeIntegrationGrant(db: ControlDatabase, id: string, now: number) {
  db.sqlite.transaction(() => {
    db.sqlite.query("UPDATE integration_grants SET revoked_at=? WHERE id=? AND revoked_at IS NULL").run(now, id);
    db.sqlite.query("UPDATE oauthAccessToken SET revoked=? WHERE referenceId=? AND revoked IS NULL").run(now, id);
    db.sqlite.query("UPDATE oauthRefreshToken SET revoked=? WHERE referenceId=? AND revoked IS NULL").run(now, id);
  })();
}

const lastUsedInterval = 60_000;

export function touchIntegrationGrant(db: ControlDatabase, id: string, now: number) {
  db.sqlite
    .query("UPDATE integration_grants SET last_used_at=? WHERE id=? AND (last_used_at IS NULL OR last_used_at<?)")
    .run(now, id, now - lastUsedInterval);
}

export function grantSite(db: ControlDatabase, grant: Pick<IntegrationGrant, "teamId" | "siteIds">, siteId: string): Site | null {
  return (
    db.sqlite
      .query<Site, [string, string, string]>(
        `${siteSelect} WHERE s.id=? AND s.team_id=? AND EXISTS(SELECT 1 FROM json_each(?) j WHERE j.value=s.id)`,
      )
      .get(siteId, grant.teamId, JSON.stringify(grant.siteIds)) ?? null
  );
}

export function grantSites(db: ControlDatabase, grant: Pick<IntegrationGrant, "teamId" | "siteIds">): Site[] {
  return db.sqlite
    .query<Site, [string, string]>(
      `${siteSelect} WHERE s.team_id=? AND EXISTS(SELECT 1 FROM json_each(?) j WHERE j.value=s.id) ORDER BY s.created_at`,
    )
    .all(grant.teamId, JSON.stringify(grant.siteIds));
}
