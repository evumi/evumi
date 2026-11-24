import { expect, test } from "bun:test";
import { HttpError, annotationLimit } from "@evumi/shared";
import {
  ControlDatabase, createAnnotation, createApiKey, deleteAnnotation, listAnnotations, saveSiteMember,
  siteAnnotations, updateAnnotation,
} from "./index";

const now = Date.UTC(2026, 10, 24, 12);

function fixture() {
  const db = new ControlDatabase(":memory:");
  for (const id of ["owner", "viewer", "editor", "guest", "other"])
    db.sqlite.query("INSERT INTO user(id,name,email,created_at,updated_at) VALUES (?,?,?,0,0)").run(id, id, `${id}@example.test`);
  const team = db.createTeam("owner", "Team");
  const site = db.createSite("owner", team.id, "annotations.test", "UTC");
  const add = db.sqlite.query("INSERT INTO memberships(team_id,user_id,role,created_at) VALUES (?,?,?,0)");
  add.run(team.id, "viewer", "viewer");
  add.run(team.id, "editor", "editor");
  saveSiteMember(db, "owner", site.id, { email: "guest@example.test", role: "viewer" });
  return { db, team, site };
}
const status = (run: () => unknown) => {
  try { run(); } catch (error) { return error instanceof HttpError ? error.status : 500; }
  return 200;
};
const user = (userId: string) => ({ kind: "user" as const, userId });

test("members and site guests read annotations; editors and site editor grants manage them", () => {
  const { db, site } = fixture();
  const release = createAnnotation(db, user("editor"), site.id, { text: "  Release 2.0 ", timestamp: now - 3600000 }, { now });
  expect(release).toMatchObject({ text: "Release 2.0", timestamp: now - 3600000, source: "console", creator: { type: "user", id: "editor", name: "editor" } });
  for (const reader of ["owner", "viewer", "editor", "guest"])
    expect(listAnnotations(db, reader, site.id).annotations.map((a) => a.id)).toEqual([release.id]);
  expect(listAnnotations(db, "viewer", site.id).canEdit).toBe(false);
  expect(listAnnotations(db, "guest", site.id).canEdit).toBe(false);
  expect(listAnnotations(db, "editor", site.id).canEdit).toBe(true);

  // Viewers and viewer grants cannot add, change or delete; outsiders do not see the site.
  for (const actor of ["viewer", "guest"]) {
    expect(status(() => createAnnotation(db, user(actor), site.id, { text: "No" }, { now }))).toBe(403);
    expect(status(() => updateAnnotation(db, user(actor), site.id, release.id, { text: "No" }, now))).toBe(403);
    expect(status(() => deleteAnnotation(db, user(actor), site.id, release.id))).toBe(403);
  }
  expect(status(() => listAnnotations(db, "other", site.id))).toBe(404);
  expect(status(() => createAnnotation(db, user("other"), site.id, { text: "No" }, { now }))).toBe(404);

  saveSiteMember(db, "owner", site.id, { email: "guest@example.test", role: "editor" });
  expect(listAnnotations(db, "guest", site.id).canEdit).toBe(true);
  const edited = updateAnnotation(db, user("guest"), site.id, release.id, { text: "Release 2.0.1" }, now + 1);
  expect(edited).toMatchObject({ text: "Release 2.0.1", timestamp: now - 3600000, updatedAt: now + 1, creator: { id: "editor" } });
  expect(updateAnnotation(db, user("owner"), site.id, release.id, { timestamp: new Date(now).toISOString() }, now + 2).timestamp).toBe(now);
  expect(status(() => updateAnnotation(db, user("owner"), site.id, "missing", { text: "x" }, now))).toBe(404);
  expect(deleteAnnotation(db, user("guest"), site.id, release.id)).toEqual({ deleted: true });
  expect(status(() => deleteAnnotation(db, user("guest"), site.id, release.id))).toBe(404);
});

test("annotation input is validated: trimmed one-line text of 1-200 characters and a sane time", () => {
  const { db, site } = fixture();
  const create = (raw: unknown) => status(() => createAnnotation(db, user("owner"), site.id, raw, { now }));
  for (const bad of [
    {}, { text: "" }, { text: "   " }, { text: "x".repeat(201) }, { text: "two\nlines" },
    { text: "Seconds", timestamp: Math.floor(now / 1000) }, { text: "Far", timestamp: now + 367 * 86400000 },
    { text: "Local", timestamp: "2026-11-24T10:00" }, { text: "Float", timestamp: now + 0.5 }, { text: "Extra", siteId: site.id },
  ]) expect(create(bad)).toBe(400);
  // 200 characters counted as characters, not UTF-16 units; markup is plain text.
  const emoji = createAnnotation(db, user("owner"), site.id, { text: "🚀".repeat(200) }, { now });
  expect(emoji.timestamp).toBe(now);
  expect(createAnnotation(db, user("owner"), site.id, { text: "<b>Launch</b>", timestamp: "2026-11-24T10:00:00+09:00" }, { now }))
    .toMatchObject({ text: "<b>Launch</b>", timestamp: Date.UTC(2026, 10, 24, 1) });
  expect(status(() => updateAnnotation(db, user("owner"), site.id, emoji.id, {}, now))).toBe(400);
});

test("lists filter by [start, end), return newest first and report truncation", () => {
  const { db, site } = fixture();
  for (let i = 0; i < 5; i++) createAnnotation(db, user("owner"), site.id, { text: `A${i}`, timestamp: now + i * 1000 }, { now });
  expect(siteAnnotations(db, site.id).annotations.map((a) => a.text)).toEqual(["A4", "A3", "A2", "A1", "A0"]);
  expect(siteAnnotations(db, site.id, { start: String(now + 1000), end: String(now + 3000) }).annotations.map((a) => a.text)).toEqual(["A2", "A1"]);
  expect(siteAnnotations(db, site.id, { limit: "2" })).toMatchObject({ hasMore: true, annotations: [{ text: "A4" }, { text: "A3" }] });
  expect(siteAnnotations(db, site.id, { limit: "5" }).hasMore).toBe(false);
  for (const bad of [{ limit: "0" }, { limit: "1001" }, { start: "-1" }, { start: "5", end: "5" }, { end: "x" }])
    expect(status(() => siteAnnotations(db, site.id, bad))).toBe(400);
});

test("API keys and integrations are recorded as creators; integrations are idempotent per reference", () => {
  const { db, team, site } = fixture();
  const key = createApiKey(db, "owner", team.id, { name: "CI deploys", kind: "sites" });
  const api = createAnnotation(db, { kind: "apiKey", userId: "owner", keyId: key.id }, site.id, { text: "Deploy" }, { now });
  expect(api).toMatchObject({ source: "api", creator: { type: "apiKey", id: key.id, name: "CI deploys" } });
  db.sqlite.query(`INSERT INTO "oauthClient"(id,"clientId","name","redirectUris") VALUES ('c','berth','Berth','[]')`).run();
  const integration = { kind: "integration" as const, clientId: "berth" };
  const first = createAnnotation(db, integration, site.id, { text: "Deployment live" }, { externalRef: "deploy:1", now });
  expect(first).toMatchObject({ source: "integration", creator: { type: "integration", id: "berth", name: "Berth" } });
  expect(first.existing).toBeUndefined();
  const again = createAnnotation(db, integration, site.id, { text: "Deployment live (retry)" }, { externalRef: "deploy:1", now: now + 1 });
  expect(again).toMatchObject({ id: first.id, text: "Deployment live", existing: true });
  expect(status(() => createAnnotation(db, user("owner"), site.id, { text: "x" }, { externalRef: "deploy:1", now }))).toBe(400);
  // Deleting the client keeps the annotation without its creator.
  db.sqlite.query(`DELETE FROM "oauthClient" WHERE "clientId"='berth'`).run();
  expect(siteAnnotations(db, site.id).annotations.find((a) => a.id === first.id)!.creator).toEqual({ type: "integration", id: null, name: null });
});

test("a reference another app process added after this one checked returns that annotation, not an error", () => {
  const { db, site } = fixture();
  db.sqlite.query(`INSERT INTO "oauthClient"(id,"clientId","name","redirectUris") VALUES ('c','berth','Berth','[]')`).run();
  const integration = { kind: "integration" as const, clientId: "berth" };
  const first = createAnnotation(db, integration, site.id, { text: "From the other process" }, { externalRef: "deploy:2", now });
  // A rolling deploy: this process looked the reference up before the other one committed it.
  const query = db.sqlite.query.bind(db.sqlite);
  let stale = true;
  db.sqlite.query = ((sql: string) => {
    if (stale && sql.startsWith("SELECT id FROM annotations WHERE site_id=? AND client_id=? AND external_ref=?")) {
      stale = false;
      return { get: () => null };
    }
    return query(sql);
  }) as typeof db.sqlite.query;
  const retry = createAnnotation(db, integration, site.id, { text: "From this process" }, { externalRef: "deploy:2", now: now + 1 });
  expect(stale).toBe(false);
  expect(retry).toMatchObject({ id: first.id, text: "From the other process", existing: true });
  expect(siteAnnotations(db, site.id).annotations.map((a) => a.id)).toEqual([first.id]);
  // Without a reference nothing conflicts.
  expect(createAnnotation(db, integration, site.id, { text: "No reference" }, { now }).existing).toBeUndefined();
});

test("each site keeps at most 1000 annotations, and deleting the site removes them", () => {
  const { db, site } = fixture();
  const insert = db.sqlite.query("INSERT INTO annotations(id,site_id,occurred_at,text,source,created_at,updated_at) VALUES (?,?,?,?,'console',0,0)");
  db.sqlite.transaction(() => { for (let i = 0; i < annotationLimit; i++) insert.run(crypto.randomUUID(), site.id, now, `n${i}`); })();
  expect(status(() => createAnnotation(db, user("owner"), site.id, { text: "One more" }, { now }))).toBe(409);
  expect(siteAnnotations(db, site.id, { limit: "1000" })).toMatchObject({ hasMore: false });
  db.sqlite.query("DELETE FROM site_domains WHERE site_id=?").run(site.id);
  db.sqlite.query("DELETE FROM site_preferences WHERE site_id=?").run(site.id);
  db.sqlite.query("DELETE FROM site_grants WHERE site_id=?").run(site.id);
  db.sqlite.query("DELETE FROM sites WHERE id=?").run(site.id);
  expect(db.sqlite.query("SELECT count(*) n FROM annotations").get()).toEqual({ n: 0 });
});
