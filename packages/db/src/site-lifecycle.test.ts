import { afterEach, describe, expect, test } from "bun:test";
import { ControlDatabase } from "./index";
import { savePreferences, sitePreferences } from "./settings";
import { createSegment } from "./segments";
import { createAnnotation } from "./annotations";
import { createApiKey } from "./api-keys";
import { recordPaymentDelivery, recordPaymentEvent, rememberPaymentAttribution, savePaymentConnection } from "./payments";
import {
  deleteSiteControl,
  getSiteRetentionDays,
  listSitesWithRetention,
  setSiteRetentionDays,
} from "./site-lifecycle";

const dbs: ControlDatabase[] = [];

function openDb() {
  const db = new ControlDatabase(":memory:");
  dbs.push(db);
  return db;
}

function seedUser(db: ControlDatabase, id: string, email: string, name = id) {
  const now = Date.now();
  db.sqlite
    .query(
      "INSERT INTO user(id,name,email,email_verified,created_at,updated_at) VALUES (?,?,?,1,?,?)",
    )
    .run(id, name, email, now, now);
}

function seedOAuthClient(db: ControlDatabase, clientId: string, userId: string) {
  const now = Date.now();
  db.sqlite
    .query(
      'INSERT INTO "oauthClient"(id,"clientId","userId","redirectUris","createdAt","updatedAt",name) VALUES (?,?,?,?,?,?,?)',
    )
    .run(
      `oc_${clientId}`,
      clientId,
      userId,
      '["https://client.example.com/cb"]',
      now,
      now,
      "Test Client",
    );
}

afterEach(() => {
  while (dbs.length) {
    dbs.pop()!.close();
  }
});

describe("packages/db site-lifecycle", () => {
  test("deleteSiteControl cleanly removes every FK & JSON reference with foreign_keys=ON while preserving sibling sites", () => {
    const db = openDb();
    const now = Date.now();

    // Confirm foreign_keys PRAGMA is enabled
    const fk = db.sqlite.query<{ foreign_keys: number }, []>("PRAGMA foreign_keys").get()!;
    expect(fk.foreign_keys).toBe(1);

    seedUser(db, "owner-1", "owner@example.com", "Owner");
    seedUser(db, "guest-only-a", "guesta@example.com", "Guest A");
    seedUser(db, "guest-both", "guestboth@example.com", "Guest Both");
    seedOAuthClient(db, "client-1", "owner-1");

    const team = db.createTeam("owner-1", "Acme");
    const siteA = db.createSite("owner-1", team.id, "alpha.example.com", "UTC");
    const siteB = db.createSite("owner-1", team.id, "beta.example.com", "UTC");

    // Populate EVERY table referencing sites(id) for BOTH siteA and siteB
    for (const site of [siteA, siteB]) {
      // site_domains alias
      db.sqlite.query("INSERT INTO site_domains VALUES (?,?)").run(`old.${site.domain}`, site.id);
      // site_share_aliases
      db.sqlite.query("INSERT INTO site_share_aliases VALUES (?,?)").run(`alias-${site.id.slice(0, 6)}`, site.id);
      // site_preferences
      savePreferences(db, "owner-1", site.id, { blockedIPs: ["192.0.2.1"] });
      // site_custom_properties
      db.sqlite.query("INSERT INTO site_custom_properties VALUES (?,?)").run(site.id, "plan");
      // demo_datasets
      db.sqlite.query("INSERT INTO demo_datasets VALUES (?,?,?,?)").run(site.id, "demo-v1", 100, now);
      // goals
      db.sqlite
        .query("INSERT INTO goals(id,site_id,name,kind,value,created_at,rule) VALUES (?,?,?,?,?,?,?)")
        .run(`goal-${site.id}`, site.id, "Signup", "event", "Signup", now, "{}");
      // funnels + funnel_versions
      db.saveFunnel("owner-1", site.id, {
        name: "Checkout",
        definition: {
          mode: "sequential",
          windowMinutes: 30,
          counting: "sessions",
          steps: [
            { name: "Pricing", kind: "page", value: "/pricing", match: "exact" },
            { name: "Signup", kind: "event", value: "Signup", match: "exact" },
          ],
        },
      });
      // segments
      createSegment(db, "owner-1", site.id, {
        name: "Organic",
        type: "site",
        filters: [{ dimension: "source", operator: "is", values: ["Google"] }],
      });
      // annotations
      createAnnotation(db, { kind: "user", userId: "owner-1" }, site.id, {
        timestamp: now,
        text: "Release v1",
      });
      // google_connections, google_ga4_connections, google_oauth_states
      db.sqlite.query("INSERT INTO google_connections VALUES (?,?,?,?)").run(site.id, "sealed", "sc-domain:x", now);
      db.sqlite.query("INSERT INTO google_ga4_connections VALUES (?,?,?,?)").run(site.id, `ga4-${site.id}`, "sealed", now);
      db.sqlite
        .query("INSERT INTO google_oauth_states(state_hash,user_id,site_id,verifier,expires_at,purpose) VALUES (?,?,?,?,?,?)")
        .run(`st-${site.id}`, "owner-1", site.id, "verifier", now + 60_000, "ga4");
      // import_runs + ga4_import_runs
      const impId = `imp-${site.id}`;
      db.sqlite
        .query("INSERT INTO import_runs(id,site_id,team_id,user_id,timezone,filename,bytes,state,created_at,source) VALUES (?,?,?,?,?,?,?,?,?,?)")
        .run(impId, site.id, team.id, "owner-1", "UTC", "export.zip", 1024, "published", now, "ga4");
      db.sqlite
        .query("INSERT INTO ga4_import_runs(id,config,checkpoint,progress) VALUES (?,?,?,?)")
        .run(impId, "{}", "{}", "{}");
      // ce_import_runs + ce_import_files + ce_config_applications
      const ceId = `ce-${site.id}`;
      db.sqlite
        .query("INSERT INTO ce_import_runs(id,site_id,team_id,user_id,source_site_id,timezone,start_at,end_at,snapshot_id,manifest,manifest_sha256,bytes,state,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
        .run(ceId, site.id, team.id, "owner-1", "1", "UTC", 1000, 2000, "snap-1", "{}", "sha", 100, "ready", now);
      db.sqlite
        .query("INSERT INTO ce_import_files(run_id,filename,bytes,sha256,received,verified) VALUES (?,?,?,?,1,1)")
        .run(ceId, "events.ndjson", 100, "sha");
      db.sqlite
        .query("INSERT INTO ce_config_applications(run_id,site_id,actor_id,preview_token,selected_keys,changes,applied_at) VALUES (?,?,?,?,?,?,?)")
        .run(ceId, site.id, "owner-1", "tok", "[]", "[]", now);
      // site_external_refs
      db.sqlite
        .query("INSERT INTO site_external_refs(client_id,external_ref,site_id,created_at) VALUES (?,?,?,?)")
        .run("client-1", `ext-${site.id}`, site.id, now);
      // site_share_links
      db.sqlite
        .query("INSERT INTO site_share_links(id,site_id,name,slug,allow_embed,created_at,created_by) VALUES (?,?,?,?,0,?,?)")
        .run(`share-${site.id}`, site.id, "Investor link", `slug-${site.id}`, now, "owner-1");
      // payment_connections, payment_events, payment_attributions, payment_deliveries
      savePaymentConnection(db, { siteId: site.id, provider: "stripe", secrets: "sealed", secretHint: "…abcd", previousUntil: null, acceptTest: false, userId: "owner-1", rotated: false, now });
      recordPaymentEvent(db, site.id, "stripe", `event-${site.id}`, `payment-${site.id}`, now);
      rememberPaymentAttribution(db, site.id, "stripe", [`subscription-${site.id}`], { visitorIds: ["a".repeat(32)], at: now }, now);
      recordPaymentDelivery(db, site.id, "stripe", "accepted_unattributed", now);
    }

    // Verify dynamically that EVERY table with a foreign key to `sites` has at least 1 row for siteA!
    const allTables = db.sqlite
      .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table'")
      .all()
      .map((r) => r.name);
    for (const table of allTables) {
      const fks = db.sqlite
        .query<{ table: string; from: string }, []>(`PRAGMA foreign_key_list("${table}")`)
        .all();
      const siteFk = fks.find((f) => f.table === "sites");
      if (siteFk && table !== "site_grants") {
        const count = db.sqlite
          .query<{ n: number }, [string]>(`SELECT count(*) n FROM "${table}" WHERE "${siteFk.from}" = ?`)
          .get(siteA.id)!.n;
        expect(count, `Expected table ${table} to be populated in FK test`).toBeGreaterThan(0);
      }
    }

    // Guest memberships & site_grants
    db.sqlite
      .query("INSERT INTO memberships(team_id,user_id,role,created_at) VALUES (?,?,?,?)")
      .run(team.id, "guest-only-a", "guest", now);
    db.sqlite
      .query("INSERT INTO memberships(team_id,user_id,role,created_at) VALUES (?,?,?,?)")
      .run(team.id, "guest-both", "guest", now);
    db.sqlite.query("INSERT INTO site_grants VALUES (?,?,?)").run(siteA.id, "guest-only-a", "viewer");
    db.sqlite.query("INSERT INTO site_grants VALUES (?,?,?)").run(siteA.id, "guest-both", "editor");
    db.sqlite.query("INSERT INTO site_grants VALUES (?,?,?)").run(siteB.id, "guest-both", "viewer");

    // API keys: single-site, multi-site, whole-team
    const keyOnlyA = createApiKey(db, "owner-1", team.id, { name: "Only A", siteIds: [siteA.id] }, now);
    const keyBoth = createApiKey(db, "owner-1", team.id, { name: "Both", siteIds: [siteA.id, siteB.id] }, now);
    const keyTeam = createApiKey(db, "owner-1", team.id, { name: "Whole Team" }, now);

    // Legacy mcp_grants + team_mcp_grants + integration_grants + oauthAccessToken
    db.sqlite
      .query("INSERT INTO mcp_grants(user_id,client_id,site_ids,authorized_at) VALUES (?,?,?,?)")
      .run("owner-1", "client-1", JSON.stringify([siteA.id]), now);
    db.sqlite
      .query("INSERT INTO team_mcp_grants(id,team_id,user_id,client_id,site_ids,channel_ids,scopes,authorized_at,expires_at) VALUES (?,?,?,?,?,?,?,?,?)")
      .run("tmg-1", team.id, "owner-1", "client-1", JSON.stringify([siteA.id, siteB.id]), "[]", "analytics:read", now, now + 86400_000);
    seedOAuthClient(db, "client-2", "owner-1");
    db.sqlite
      .query("INSERT INTO team_mcp_grants(id,team_id,user_id,client_id,site_ids,channel_ids,scopes,authorized_at,expires_at) VALUES (?,?,?,?,?,?,?,?,?)")
      .run("tmg-only-a", team.id, "owner-1", "client-2", JSON.stringify([siteA.id]), "[]", "analytics:read", now, now + 86400_000);
    db.sqlite
      .query("INSERT INTO integration_grants(id,team_id,client_id,site_ids,scopes,approved_by,approved_at,site_hint) VALUES (?,?,?,?,?,?,?,?)")
      .run("ig-only-a", team.id, "client-1", JSON.stringify([siteA.id]), "analytics:read", "owner-1", now, "alpha.example.com");
    db.sqlite
      .query("INSERT INTO integration_grants(id,team_id,client_id,site_ids,scopes,approved_by,approved_at,site_hint) VALUES (?,?,?,?,?,?,?,?)")
      .run("ig-both", team.id, "client-1", JSON.stringify([siteA.id, siteB.id]), "analytics:read", "owner-1", now, "all");
    db.sqlite
      .query('INSERT INTO "oauthAccessToken"(id,token,"clientId","userId","referenceId","expiresAt","createdAt",scopes) VALUES (?,?,?,?,?,?,?,?)')
      .run("tok-ig-a", "tok_val_a", "client-1", "owner-1", "ig-only-a", now + 60_000, now, "analytics:read");

    // Notifications: credential, channel, single-site rule, multi-site rule, run
    db.sqlite
      .query("INSERT INTO notification_credentials(id,team_id,provider,ciphertext,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?)")
      .run("cred-1", team.id, "webhook", "sealed", "owner-1", now, now);
    db.sqlite
      .query("INSERT INTO notification_channels(id,team_id,name,provider,credential_id,parameters,site_ids,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)")
      .run("chan-1", team.id, "Alerts", "webhook", "cred-1", "{}", JSON.stringify([siteA.id, siteB.id]), "active", now, now);
    db.sqlite
      .query("INSERT INTO notification_channels(id,team_id,name,provider,credential_id,parameters,site_ids,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)")
      .run("chan-only-a", team.id, "Only A", "webhook", "cred-1", "{}", JSON.stringify([siteA.id]), "active", now, now);
    db.sqlite
      .query("INSERT INTO notification_rules(id,team_id,name,config,status,user_id,next_run_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)")
      .run("rule-only-a", team.id, "Daily A", JSON.stringify({ kind: "daily", siteIds: [siteA.id], channelIds: ["chan-1"] }), "active", "owner-1", now + 60_000, now, now);
    db.sqlite
      .query("INSERT INTO notification_rules(id,team_id,name,config,status,user_id,next_run_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)")
      .run("rule-both", team.id, "Daily Both", JSON.stringify({ kind: "daily", siteIds: [siteA.id, siteB.id], channelIds: ["chan-1"] }), "active", "owner-1", now + 60_000, now, now);
    db.sqlite
      .query("INSERT INTO notification_runs(id,team_id,rule_id,occurrence,site_ids,user_id,status,created_at,expires_at) VALUES (?,?,?,?,?,?,?,?,?)")
      .run("run-1", team.id, "rule-both", "occ-1", JSON.stringify([siteA.id, siteB.id]), "owner-1", "completed", now, now + 86400_000);

    const revBefore = db.ingestRevision;
    const deleted = deleteSiteControl(db, siteA.id, now + 5000);

    expect(deleted).toEqual({
      siteId: siteA.id,
      teamId: team.id,
      domain: "alpha.example.com",
    });
    expect(db.ingestRevision).toBe(revBefore + 1);
    expect(db.resolveDomain("alpha.example.com")).toBeNull();
    expect(db.resolveDomain("old.alpha.example.com")).toBeNull();

    // Orphaned guest removed; multi-site guest preserved
    expect(db.sqlite.query("SELECT 1 FROM memberships WHERE team_id=? AND user_id='guest-only-a'").get(team.id)).toBeNull();
    expect(db.sqlite.query("SELECT 1 FROM memberships WHERE team_id=? AND user_id='guest-both'").get(team.id)).not.toBeNull();

    // API keys pruned safely without scope escalation
    const rowOnlyA = db.sqlite.query<{ site_ids: string | null; revoked_at: number | null }, [string]>("SELECT site_ids, revoked_at FROM api_keys WHERE id=?").get(keyOnlyA.id)!;
    expect(rowOnlyA.site_ids).toBe("[]");
    expect(rowOnlyA.revoked_at).toBe(now + 5000);
    const rowBoth = db.sqlite.query<{ site_ids: string | null; revoked_at: number | null }, [string]>("SELECT site_ids, revoked_at FROM api_keys WHERE id=?").get(keyBoth.id)!;
    expect(JSON.parse(rowBoth.site_ids!)).toEqual([siteB.id]);
    expect(rowBoth.revoked_at).toBeNull();
    const rowTeam = db.sqlite.query<{ site_ids: string | null; revoked_at: number | null }, [string]>("SELECT site_ids, revoked_at FROM api_keys WHERE id=?").get(keyTeam.id)!;
    expect(rowTeam.site_ids).toBeNull();
    expect(rowTeam.revoked_at).toBeNull();

    // MCP & integration grants pruned
    const mcpGrant = db.sqlite.query<{ site_ids: string; revoked_at: number | null }, []>("SELECT site_ids, revoked_at FROM mcp_grants WHERE user_id='owner-1'").get()!;
    expect(mcpGrant.site_ids).toBe("[]");
    expect(mcpGrant.revoked_at).toBe(now + 5000);
    const teamMcp = db.sqlite.query<{ site_ids: string; revoked_at: number | null }, []>("SELECT site_ids, revoked_at FROM team_mcp_grants WHERE id='tmg-1'").get()!;
    expect(JSON.parse(teamMcp.site_ids)).toEqual([siteB.id]);
    expect(teamMcp.revoked_at).toBeNull();
    const teamMcpOnlyA = db.sqlite.query<{ site_ids: string; revoked_at: number | null }, []>("SELECT site_ids, revoked_at FROM team_mcp_grants WHERE id='tmg-only-a'").get()!;
    expect(teamMcpOnlyA.site_ids).toBe("[]");
    expect(teamMcpOnlyA.revoked_at).toBe(now + 5000);
    const igOnlyA = db.sqlite.query<{ site_ids: string; revoked_at: number | null }, []>("SELECT site_ids, revoked_at FROM integration_grants WHERE id='ig-only-a'").get()!;
    expect(igOnlyA.site_ids).toBe("[]");
    expect(igOnlyA.revoked_at).toBe(now + 5000);
    const tokIgA = db.sqlite.query<{ revoked: number | null }, []>('SELECT revoked FROM "oauthAccessToken" WHERE id=\'tok-ig-a\'').get()!;
    expect(tokIgA.revoked).toBe(now + 5000);
    const igBoth = db.sqlite.query<{ site_ids: string; revoked_at: number | null }, []>("SELECT site_ids, revoked_at FROM integration_grants WHERE id='ig-both'").get()!;
    expect(JSON.parse(igBoth.site_ids)).toEqual([siteB.id]);
    expect(igBoth.revoked_at).toBeNull();

    // Notification channels & rules pruned cleanly (single-site channel paused when emptied)
    const chan = db.sqlite.query<{ site_ids: string; status: string }, []>("SELECT site_ids, status FROM notification_channels WHERE id='chan-1'").get()!;
    expect(JSON.parse(chan.site_ids)).toEqual([siteB.id]);
    expect(chan.status).toBe("active");
    const chanOnlyA = db.sqlite.query<{ site_ids: string; status: string }, []>("SELECT site_ids, status FROM notification_channels WHERE id='chan-only-a'").get()!;
    expect(chanOnlyA.site_ids).toBe("[]");
    expect(chanOnlyA.status).toBe("paused");
    const ruleOnlyA = db.sqlite.query<{ config: string; status: string; next_run_at: number | null; last_state: string | null }, []>("SELECT config, status, next_run_at, last_state FROM notification_rules WHERE id='rule-only-a'").get()!;
    expect(JSON.parse(ruleOnlyA.config).siteIds).toEqual([]);
    expect(ruleOnlyA.status).toBe("paused");
    expect(ruleOnlyA.next_run_at).toBeNull();
    expect(ruleOnlyA.last_state).toBe("site_deleted");
    const ruleBoth = db.sqlite.query<{ config: string; status: string }, []>("SELECT config, status FROM notification_rules WHERE id='rule-both'").get()!;
    expect(JSON.parse(ruleBoth.config).siteIds).toEqual([siteB.id]);
    expect(ruleBoth.status).toBe("active");

    // Sibling siteB and all its resources remain completely intact!
    expect(db.resolveDomain("beta.example.com")?.id).toBe(siteB.id);
    expect(db.sqlite.query<{ n: number }, [string]>("SELECT count(*) n FROM goals WHERE site_id=?").get(siteB.id)!.n).toBe(1);
    expect(db.sqlite.query<{ n: number }, [string]>("SELECT count(*) n FROM funnels WHERE site_id=?").get(siteB.id)!.n).toBe(1);
    expect(db.sqlite.query<{ n: number }, [string]>("SELECT count(*) n FROM segments WHERE site_id=?").get(siteB.id)!.n).toBe(1);
    expect(db.sqlite.query<{ n: number }, [string]>("SELECT count(*) n FROM annotations WHERE site_id=?").get(siteB.id)!.n).toBe(1);
    expect(db.sqlite.query<{ n: number }, [string]>("SELECT count(*) n FROM import_runs WHERE site_id=?").get(siteB.id)!.n).toBe(1);
    expect(db.sqlite.query<{ n: number }, [string]>("SELECT count(*) n FROM ce_import_runs WHERE site_id=?").get(siteB.id)!.n).toBe(1);

    // Deleting a non-existent site throws 404
    expect(() => deleteSiteControl(db, siteA.id)).toThrow("Site not found");
  });

  test("retention policy storage preserves other preferences, bumps ingestRevision, and lists scheduled sites", () => {
    const db = openDb();
    seedUser(db, "owner-1", "owner@example.com", "Owner");
    const team = db.createTeam("owner-1", "Acme");
    const siteA = db.createSite("owner-1", team.id, "alpha.example.com", "America/New_York");
    const siteB = db.createSite("owner-1", team.id, "beta.example.com", "UTC");

    // Default retention is null (keep forever)
    expect(getSiteRetentionDays(db, siteA.id).retentionDays).toBeNull();
    expect(listSitesWithRetention(db)).toEqual([]);

    // Save ordinary preferences first
    savePreferences(db, "owner-1", siteA.id, {
      blockedIPs: ["10.0.0.1"],
      collectionEnabled: false,
    });

    const revBefore = db.ingestRevision;
    const saved = setSiteRetentionDays(db, siteA.id, 180, 123456789);
    expect(saved).toEqual({
      siteId: siteA.id,
      retentionDays: 180,
      updatedAt: 123456789,
    });
    expect(db.ingestRevision).toBe(revBefore + 1);
    expect(getSiteRetentionDays(db, siteA.id).retentionDays).toBe(180);

    // Other preferences remain preserved
    const prefs = sitePreferences(db, siteA.id);
    expect(prefs.blockedIPs).toEqual(["10.0.0.1"]);
    expect(prefs.collectionEnabled).toBe(false);

    // Updating ordinary preferences preserves retentionDays!
    savePreferences(db, "owner-1", siteA.id, { collectionEnabled: true });
    expect(getSiteRetentionDays(db, siteA.id).retentionDays).toBe(180);

    // listSitesWithRetention includes only sites with finite retention
    expect(listSitesWithRetention(db)).toEqual([
      {
        siteId: siteA.id,
        teamId: team.id,
        domain: "alpha.example.com",
        timezone: "America/New_York",
        retentionDays: 180,
      },
    ]);

    // Invalid retention values are rejected
    expect(() => setSiteRetentionDays(db, siteA.id, 6)).toThrow();
    expect(() => setSiteRetentionDays(db, siteA.id, 3651)).toThrow();
    expect(() => setSiteRetentionDays(db, siteA.id, 90.5)).toThrow();
    expect(() => setSiteRetentionDays(db, siteA.id, "90")).toThrow();

    // Clearing back to null removes from schedule list
    setSiteRetentionDays(db, siteA.id, null);
    expect(getSiteRetentionDays(db, siteA.id).retentionDays).toBeNull();
    expect(listSitesWithRetention(db)).toEqual([]);
    expect(getSiteRetentionDays(db, siteB.id).retentionDays).toBeNull();
  });

  test("deleteSiteControl resets alerting when only the deleted site was alerting and carries forward sibling anomalyAlerting otherwise", () => {
    const db = openDb();
    const now = Date.now();
    seedUser(db, "owner-1", "owner@example.com", "Owner");
    const team = db.createTeam("owner-1", "Acme");
    const siteA = db.createSite("owner-1", team.id, "alpha.example.com", "UTC");
    const siteB = db.createSite("owner-1", team.id, "beta.example.com", "UTC");

    // Rule 1: only siteA was alerting. Rule 2: both siteA and siteB were alerting.
    db.sqlite
      .query("INSERT INTO notification_rules(id,team_id,name,config,status,version,user_id,consecutive,alerting,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
      .run("rule-a-only", team.id, "A only", JSON.stringify({ kind: "anomaly", siteIds: [siteA.id, siteB.id], channelIds: [] }), "active", 1, "owner-1", 1, 1, now, now);
    db.sqlite
      .query("INSERT INTO notification_runs(id,team_id,rule_id,rule_version,occurrence,site_ids,user_id,status,evidence,created_at,expires_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
      .run("run-a-only", team.id, "rule-a-only", 1, "occ-a", JSON.stringify([siteA.id, siteB.id]), "owner-1", "scheduled", JSON.stringify({ anomalyAlerting: { [siteA.id]: "spike" } }), now, now + 3600000);

    db.sqlite
      .query("INSERT INTO notification_rules(id,team_id,name,config,status,version,user_id,consecutive,alerting,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
      .run("rule-both", team.id, "Both", JSON.stringify({ kind: "anomaly", siteIds: [siteA.id, siteB.id], channelIds: [] }), "active", 1, "owner-1", 2, 1, now, now);
    db.sqlite
      .query("INSERT INTO notification_runs(id,team_id,rule_id,rule_version,occurrence,site_ids,user_id,status,evidence,created_at,expires_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
      .run("run-both", team.id, "rule-both", 1, "occ-both", JSON.stringify([siteA.id, siteB.id]), "owner-1", "scheduled", JSON.stringify({ anomalyAlerting: { [siteA.id]: "spike", [siteB.id]: "drop" } }), now, now + 3600000);

    deleteSiteControl(db, siteA.id, now + 1000);

    const r1 = db.sqlite.query<{ version: number; alerting: number; consecutive: number }, []>("SELECT version, alerting, consecutive FROM notification_rules WHERE id='rule-a-only'").get()!;
    expect(r1).toEqual({ version: 2, alerting: 0, consecutive: 0 });

    const r2 = db.sqlite.query<{ version: number; alerting: number; consecutive: number }, []>("SELECT version, alerting, consecutive FROM notification_rules WHERE id='rule-both'").get()!;
    expect(r2).toEqual({ version: 2, alerting: 1, consecutive: 2 });
    const carried = db.sqlite
      .query<{ evidence: string }, []>("SELECT evidence FROM notification_runs WHERE rule_id='rule-both' AND rule_version=2 ORDER BY created_at DESC LIMIT 1")
      .get()!;
    expect(JSON.parse(carried.evidence).anomalyAlerting).toEqual({ [siteB.id]: "drop" });
  });
});
