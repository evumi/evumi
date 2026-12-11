import { HttpError } from "@evumi/shared";
import {
  RETENTION_MAX_DAYS,
  RETENTION_MIN_DAYS,
  validRetentionDays,
  type RetentionDays,
  type SiteRetentionPolicy,
} from "../../shared/src/retention";
import type { ControlDatabase } from "./index";

export type DeletedSiteControl = {
  siteId: string;
  teamId: string;
  domain: string;
};

export type SiteRetentionScheduleEntry = {
  siteId: string;
  teamId: string;
  domain: string;
  timezone: string;
  retentionDays: number;
};

function parseStringArray(raw: string | null): string[] | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    return parsed.filter((item): item is string => typeof item === "string");
  } catch {
    return null;
  }
}

function parseJsonObject(raw: string | null): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    return parsed as Record<string, unknown>;
  } catch {
    return {};
  }
}

function tableExists(db: ControlDatabase, name: string): boolean {
  return !!db.sqlite
    .query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
    .get(name);
}

/**
 * Toggles `collectionEnabled` inside `site_preferences` JSON immediately and bumps
 * `db.ingestRevision`. Returns the previous boolean state (defaults to `true`).
 */
export function setSiteCollectionEnabled(
  db: ControlDatabase,
  siteId: string,
  enabled: boolean,
  now = Date.now(),
): boolean {
  const previous = db.sqlite
    .transaction(() => {
      const exists = db.sqlite
        .query<{ id: string }, [string]>("SELECT id FROM sites WHERE id = ?")
        .get(siteId);
      if (!exists) throw new HttpError(404, "Site not found");

      const row = db.sqlite
        .query<{ preferences: string }, [string]>(
          "SELECT preferences FROM site_preferences WHERE site_id = ?",
        )
        .get(siteId);
      const current = parseJsonObject(row?.preferences ?? null);
      const prev = current.collectionEnabled !== false;
      const next = { ...current, collectionEnabled: enabled };

      db.sqlite
        .query(
          `INSERT INTO site_preferences(site_id, preferences, updated_at)
           VALUES (?, ?, ?)
           ON CONFLICT(site_id) DO UPDATE SET
             preferences = excluded.preferences,
             updated_at = excluded.updated_at`,
        )
        .run(siteId, JSON.stringify(next), now);

      return prev;
    })
    .immediate();

  db.bumpIngestRevision();
  return previous;
}

/**
 * Deletes a site and every dependent control-plane record in a single SQLite
 * transaction (with `PRAGMA foreign_keys = ON`), prunes the deleted `siteId`
 * from JSON scope arrays (API keys, MCP grants, integration grants, and
 * notification channels/rules/runs) without escalating scope, removes orphaned
 * guest memberships, and bumps `db.ingestRevision`.
 */
export function deleteSiteControl(
  db: ControlDatabase,
  siteId: string,
  now = Date.now(),
): DeletedSiteControl {
  const deleted = db.sqlite
    .transaction(() => {
      const site = db.sqlite
        .query<{ id: string; teamId: string; domain: string }, [string]>(
          "SELECT id, team_id teamId, domain FROM sites WHERE id = ?",
        )
        .get(siteId);
      if (!site) throw new HttpError(404, "Site not found");

      const grantedGuests = db.sqlite
        .query<{ userId: string }, [string]>(
          "SELECT user_id userId FROM site_grants WHERE site_id = ?",
        )
        .all(siteId)
        .map((r) => r.userId);

      // 1. Delete all dependent rows in leaf-to-parent order (handles FKs without ON DELETE CASCADE)
      db.sqlite
        .query(
          "DELETE FROM ce_config_applications WHERE site_id = ? OR run_id IN (SELECT id FROM ce_import_runs WHERE site_id = ?)",
        )
        .run(siteId, siteId);
      db.sqlite
        .query(
          "DELETE FROM ce_import_files WHERE run_id IN (SELECT id FROM ce_import_runs WHERE site_id = ?)",
        )
        .run(siteId);
      db.sqlite.query("DELETE FROM ce_import_runs WHERE site_id = ?").run(siteId);

      db.sqlite
        .query(
          "DELETE FROM ga4_import_runs WHERE id IN (SELECT id FROM import_runs WHERE site_id = ?)",
        )
        .run(siteId);
      db.sqlite.query("DELETE FROM import_runs WHERE site_id = ?").run(siteId);

      db.sqlite
        .query("DELETE FROM google_oauth_states WHERE site_id = ?")
        .run(siteId);
      db.sqlite
        .query("DELETE FROM google_ga4_connections WHERE site_id = ?")
        .run(siteId);
      db.sqlite
        .query("DELETE FROM google_connections WHERE site_id = ?")
        .run(siteId);

      db.sqlite
        .query(
          "DELETE FROM funnel_versions WHERE funnel_id IN (SELECT id FROM funnels WHERE site_id = ?)",
        )
        .run(siteId);
      db.sqlite.query("DELETE FROM funnels WHERE site_id = ?").run(siteId);
      db.sqlite.query("DELETE FROM goals WHERE site_id = ?").run(siteId);

      if (tableExists(db, "segments")) {
        db.sqlite.query("DELETE FROM segments WHERE site_id = ?").run(siteId);
      }
      if (tableExists(db, "annotations")) {
        db.sqlite.query("DELETE FROM annotations WHERE site_id = ?").run(siteId);
      }

      db.sqlite.query("DELETE FROM site_grants WHERE site_id = ?").run(siteId);
      for (const guestId of grantedGuests) {
        db.sqlite
          .query(
            `DELETE FROM memberships
             WHERE team_id = ? AND user_id = ? AND role = 'guest'
               AND NOT EXISTS (
                 SELECT 1 FROM site_grants g
                 JOIN sites s ON s.id = g.site_id
                 WHERE g.user_id = ? AND s.team_id = ?
               )`,
          )
          .run(site.teamId, guestId, guestId, site.teamId);
      }

      db.sqlite.query("DELETE FROM site_domains WHERE site_id = ?").run(siteId);
      if (tableExists(db, "site_share_aliases")) {
        db.sqlite
          .query("DELETE FROM site_share_aliases WHERE site_id = ?")
          .run(siteId);
      }
      db.sqlite
        .query("DELETE FROM site_preferences WHERE site_id = ?")
        .run(siteId);
      db.sqlite
        .query("DELETE FROM site_custom_properties WHERE site_id = ?")
        .run(siteId);
      db.sqlite
        .query("DELETE FROM demo_datasets WHERE site_id = ?")
        .run(siteId);
      if (tableExists(db, "site_external_refs")) {
        db.sqlite
          .query("DELETE FROM site_external_refs WHERE site_id = ?")
          .run(siteId);
      }

      // 2. Prune siteId from JSON array / config references cleanly
      // API keys: never convert an empty scoped array to NULL (NULL means whole-team scope).
      for (const row of db.sqlite
        .query<{ id: string; site_ids: string }, [string, string]>(
          "SELECT id, site_ids FROM api_keys WHERE team_id = ? AND site_ids IS NOT NULL AND instr(site_ids, ?) > 0",
        )
        .all(site.teamId, siteId)) {
        const ids = parseStringArray(row.site_ids);
        if (!ids || !ids.includes(siteId)) continue;
        const next = ids.filter((id) => id !== siteId);
        if (next.length === 0) {
          db.sqlite
            .query(
              "UPDATE api_keys SET site_ids = '[]', revoked_at = COALESCE(revoked_at, ?) WHERE id = ?",
            )
            .run(now, row.id);
        } else {
          db.sqlite
            .query("UPDATE api_keys SET site_ids = ? WHERE id = ?")
            .run(JSON.stringify(next), row.id);
        }
      }

      // Legacy user-scoped MCP grants
      if (tableExists(db, "mcp_grants")) {
        for (const row of db.sqlite
          .query<
            { user_id: string; client_id: string; site_ids: string },
            [string]
          >(
            "SELECT user_id, client_id, site_ids FROM mcp_grants WHERE instr(site_ids, ?) > 0",
          )
          .all(siteId)) {
          const ids = parseStringArray(row.site_ids);
          if (!ids || !ids.includes(siteId)) continue;
          const next = ids.filter((id) => id !== siteId);
          if (next.length === 0) {
            db.sqlite
              .query(
                "UPDATE mcp_grants SET site_ids = '[]', revoked_at = COALESCE(revoked_at, ?) WHERE user_id = ? AND client_id = ?",
              )
              .run(now, row.user_id, row.client_id);
          } else {
            db.sqlite
              .query(
                "UPDATE mcp_grants SET site_ids = ? WHERE user_id = ? AND client_id = ?",
              )
              .run(JSON.stringify(next), row.user_id, row.client_id);
          }
        }
      }

      // Team MCP grants: revoke when pruning leaves no authorized sites
      if (tableExists(db, "team_mcp_grants")) {
        for (const row of db.sqlite
          .query<{ id: string; site_ids: string }, [string, string]>(
            "SELECT id, site_ids FROM team_mcp_grants WHERE team_id = ? AND instr(site_ids, ?) > 0",
          )
          .all(site.teamId, siteId)) {
          const ids = parseStringArray(row.site_ids);
          if (!ids || !ids.includes(siteId)) continue;
          const next = ids.filter((id) => id !== siteId);
          if (next.length === 0) {
            db.sqlite
              .query(
                "UPDATE team_mcp_grants SET site_ids = '[]', revoked_at = COALESCE(revoked_at, ?) WHERE id = ?",
              )
              .run(now, row.id);
          } else {
            db.sqlite
              .query("UPDATE team_mcp_grants SET site_ids = ? WHERE id = ?")
              .run(JSON.stringify(next), row.id);
          }
        }
      }

      // SDK integration grants
      if (tableExists(db, "integration_grants")) {
        for (const row of db.sqlite
          .query<{ id: string; site_ids: string }, [string, string]>(
            "SELECT id, site_ids FROM integration_grants WHERE team_id = ? AND instr(site_ids, ?) > 0",
          )
          .all(site.teamId, siteId)) {
          const ids = parseStringArray(row.site_ids);
          if (!ids || !ids.includes(siteId)) continue;
          const next = ids.filter((id) => id !== siteId);
          if (next.length === 0) {
            db.sqlite
              .query(
                "UPDATE integration_grants SET site_ids = '[]', revoked_at = COALESCE(revoked_at, ?) WHERE id = ?",
              )
              .run(now, row.id);
            if (tableExists(db, "oauthAccessToken")) {
              db.sqlite
                .query(
                  'UPDATE "oauthAccessToken" SET revoked = ? WHERE "referenceId" = ? AND revoked IS NULL',
                )
                .run(now, row.id);
            }
            if (tableExists(db, "oauthRefreshToken")) {
              db.sqlite
                .query(
                  'UPDATE "oauthRefreshToken" SET revoked = ? WHERE "referenceId" = ? AND revoked IS NULL',
                )
                .run(now, row.id);
            }
          } else {
            db.sqlite
              .query("UPDATE integration_grants SET site_ids = ? WHERE id = ?")
              .run(JSON.stringify(next), row.id);
          }
        }
      }

      // Notification channels: pause active channels left with 0 sites
      if (tableExists(db, "notification_channels")) {
        for (const row of db.sqlite
          .query<{ id: string; site_ids: string }, [string, string]>(
            "SELECT id, site_ids FROM notification_channels WHERE team_id = ? AND instr(site_ids, ?) > 0",
          )
          .all(site.teamId, siteId)) {
          const ids = parseStringArray(row.site_ids);
          if (!ids || !ids.includes(siteId)) continue;
          const next = ids.filter((id) => id !== siteId);
          if (next.length === 0) {
            db.sqlite
              .query(
                `UPDATE notification_channels
                 SET site_ids = '[]',
                     status = CASE WHEN status = 'archived' THEN status ELSE 'paused' END,
                     version = version + 1,
                     updated_at = ?
                 WHERE id = ?`,
              )
              .run(now, row.id);
          } else {
            db.sqlite
              .query(
                "UPDATE notification_channels SET site_ids = ?, version = version + 1, updated_at = ? WHERE id = ?",
              )
              .run(JSON.stringify(next), now, row.id);
          }
        }
      }

      // Notification rules (config.siteIds); pause any active rule left with 0 sites
      if (tableExists(db, "notification_rules")) {
        const hasRunsTable = tableExists(db, "notification_runs");
        for (const row of db.sqlite
          .query<
            {
              id: string;
              config: string;
              status: string;
              version: number;
              alerting: number;
              consecutive: number;
              user_id: string;
              grant_id: string | null;
            },
            [string, string]
          >(
            "SELECT id, config, status, version, alerting, consecutive, user_id, grant_id FROM notification_rules WHERE team_id = ? AND instr(config, ?) > 0",
          )
          .all(site.teamId, siteId)) {
          const cfg = parseJsonObject(row.config);
          if (!Array.isArray(cfg.siteIds) || !cfg.siteIds.includes(siteId)) {
            continue;
          }
          const nextSiteIds = (cfg.siteIds as unknown[]).filter(
            (id): id is string => typeof id === "string" && id !== siteId,
          );
          const nextConfig = { ...cfg, siteIds: nextSiteIds };
          if (nextSiteIds.length === 0) {
            db.sqlite
              .query(
                `UPDATE notification_rules
                 SET config = ?,
                     status = CASE WHEN status = 'archived' THEN status ELSE 'paused' END,
                     next_run_at = NULL,
                     occurrence_at = NULL,
                     evaluation_lease_until = NULL,
                     last_state = 'site_deleted',
                     consecutive = 0,
                     alerting = 0,
                     version = version + 1,
                     updated_at = ?
                 WHERE id = ?`,
              )
              .run(JSON.stringify(nextConfig), now, row.id);
          } else {
            const nextVersion = row.version + 1;
            let nextAlerting = 0;
            let nextConsecutive = 0;
            let carriedAnomalyAlerting: Record<string, "spike" | "drop"> | null =
              null;
            if (cfg.kind === "anomaly" && row.alerting && hasRunsTable) {
              const priorRun = db.sqlite
                .query<{ evidence: string | null }, [string, number]>(
                  "SELECT evidence FROM notification_runs WHERE rule_id = ? AND rule_version = ? AND status IN ('scheduled','evaluated') ORDER BY created_at DESC, id DESC LIMIT 1",
                )
                .get(row.id, row.version);
              const priorEvidence = parseJsonObject(priorRun?.evidence ?? null);
              const priorMap =
                priorEvidence.anomalyAlerting &&
                typeof priorEvidence.anomalyAlerting === "object" &&
                !Array.isArray(priorEvidence.anomalyAlerting)
                  ? (priorEvidence.anomalyAlerting as Record<string, unknown>)
                  : null;
              if (priorMap) {
                const remaining: Record<string, "spike" | "drop"> = {};
                for (const [sid, dir] of Object.entries(priorMap)) {
                  if (
                    sid !== siteId &&
                    nextSiteIds.includes(sid) &&
                    (dir === "spike" || dir === "drop")
                  ) {
                    remaining[sid] = dir;
                  }
                }
                if (Object.keys(remaining).length > 0) {
                  nextAlerting = 1;
                  nextConsecutive = row.consecutive;
                  carriedAnomalyAlerting = remaining;
                }
              }
            }
            db.sqlite
              .query(
                "UPDATE notification_rules SET config = ?, consecutive = ?, alerting = ?, version = ?, updated_at = ? WHERE id = ?",
              )
              .run(
                JSON.stringify(nextConfig),
                nextConsecutive,
                nextAlerting,
                nextVersion,
                now,
                row.id,
              );
            if (carriedAnomalyAlerting) {
              db.sqlite
                .query(
                  "INSERT INTO notification_runs(id,team_id,rule_id,rule_version,occurrence,site_ids,user_id,grant_id,status,evidence,payload,created_at,expires_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
                )
                .run(
                  crypto.randomUUID(),
                  site.teamId,
                  row.id,
                  nextVersion,
                  `site-deleted:${row.id}:${nextVersion}:${crypto.randomUUID()}`,
                  JSON.stringify(nextSiteIds),
                  row.user_id,
                  row.grant_id,
                  "evaluated",
                  JSON.stringify({
                    qualifies: true,
                    consecutive: nextConsecutive,
                    alertBaselines: {},
                    anomalyAlerting: carriedAnomalyAlerting,
                  }),
                  null,
                  now,
                  now + 3600000,
                );
            }
          }
        }
      }

      // Notification runs (prune deleted siteId from historical site_ids array)
      if (tableExists(db, "notification_runs")) {
        for (const row of db.sqlite
          .query<{ id: string; site_ids: string }, [string, string]>(
            "SELECT id, site_ids FROM notification_runs WHERE team_id = ? AND instr(site_ids, ?) > 0",
          )
          .all(site.teamId, siteId)) {
          const ids = parseStringArray(row.site_ids);
          if (!ids || !ids.includes(siteId)) continue;
          const next = ids.filter((id) => id !== siteId);
          db.sqlite
            .query("UPDATE notification_runs SET site_ids = ? WHERE id = ?")
            .run(JSON.stringify(next), row.id);
        }
      }

      // 3. Delete the site row itself
      db.sqlite.query("DELETE FROM sites WHERE id = ?").run(siteId);

      return {
        siteId: site.id,
        teamId: site.teamId,
        domain: site.domain,
      };
    })
    .immediate();

  db.bumpIngestRevision();
  return deleted;
}

function extractRetentionDays(raw: unknown): RetentionDays {
  if (
    typeof raw === "number" &&
    Number.isInteger(raw) &&
    raw >= RETENTION_MIN_DAYS &&
    raw <= RETENTION_MAX_DAYS
  ) {
    return raw;
  }
  return null;
}

/** Reads `retentionDays` from `site_preferences` JSON (`null` = keep forever). */
export function getSiteRetentionDays(
  db: ControlDatabase,
  siteId: string,
): SiteRetentionPolicy {
  const exists = db.sqlite
    .query<{ id: string }, [string]>("SELECT id FROM sites WHERE id = ?")
    .get(siteId);
  if (!exists) throw new HttpError(404, "Site not found");

  const row = db.sqlite
    .query<{ preferences: string; updated_at: number }, [string]>(
      "SELECT preferences, updated_at FROM site_preferences WHERE site_id = ?",
    )
    .get(siteId);
  if (!row) {
    return { siteId, retentionDays: null, updatedAt: null };
  }
  const prefs = parseJsonObject(row.preferences);
  return {
    siteId,
    retentionDays: extractRetentionDays(prefs.retentionDays),
    updatedAt: row.updated_at,
  };
}

/**
 * Persists `retentionDays` inside `site_preferences` JSON while preserving all
 * existing preference fields, then bumps `db.ingestRevision`.
 */
export function setSiteRetentionDays(
  db: ControlDatabase,
  siteId: string,
  days: unknown,
  now = Date.now(),
): SiteRetentionPolicy {
  const retentionDays = validRetentionDays(days);

  const policy = db.sqlite
    .transaction(() => {
      const exists = db.sqlite
        .query<{ id: string }, [string]>("SELECT id FROM sites WHERE id = ?")
        .get(siteId);
      if (!exists) throw new HttpError(404, "Site not found");

      const row = db.sqlite
        .query<{ preferences: string }, [string]>(
          "SELECT preferences FROM site_preferences WHERE site_id = ?",
        )
        .get(siteId);
      const current = parseJsonObject(row?.preferences ?? null);
      const next = { ...current, retentionDays };

      db.sqlite
        .query(
          `INSERT INTO site_preferences(site_id, preferences, updated_at)
           VALUES (?, ?, ?)
           ON CONFLICT(site_id) DO UPDATE SET
             preferences = excluded.preferences,
             updated_at = excluded.updated_at`,
        )
        .run(siteId, JSON.stringify(next), now);

      return { siteId, retentionDays, updatedAt: now };
    })
    .immediate();

  db.bumpIngestRevision();
  return policy;
}

/**
 * Lists every site with a configured finite retention policy for the scheduled
 * background retention sweep.
 */
export function listSitesWithRetention(
  db: ControlDatabase,
): SiteRetentionScheduleEntry[] {
  const rows = db.sqlite
    .query<
      {
        siteId: string;
        teamId: string;
        domain: string;
        timezone: string;
        preferences: string;
      },
      []
    >(
      `SELECT s.id siteId, s.team_id teamId, s.domain, s.timezone, p.preferences
       FROM sites s
       JOIN site_preferences p ON p.site_id = s.id
       WHERE json_extract(p.preferences, '$.retentionDays') IS NOT NULL
       ORDER BY s.created_at, s.id`,
    )
    .all();

  const result: SiteRetentionScheduleEntry[] = [];
  for (const row of rows) {
    const prefs = parseJsonObject(row.preferences);
    const retentionDays = extractRetentionDays(prefs.retentionDays);
    if (retentionDays !== null) {
      result.push({
        siteId: row.siteId,
        teamId: row.teamId,
        domain: row.domain,
        timezone: row.timezone,
        retentionDays,
      });
    }
  }
  return result;
}
