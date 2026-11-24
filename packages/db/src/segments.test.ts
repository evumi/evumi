import { expect, test } from "bun:test";
import { HttpError } from "@evumi/shared";
import { ControlDatabase, createSegment, deleteSegment, listSegments, removeSiteMember, saveSiteMember, segmentFilters, updateSegment } from "./index";

const page = [{ dimension: "page", operator: "is", values: ["/pricing"] }];

function fixture() {
  const db = new ControlDatabase(":memory:");
  for (const id of ["owner", "viewer", "editor", "guest", "other"])
    db.sqlite.query("INSERT INTO user(id,name,email,created_at,updated_at) VALUES (?,?,?,0,0)").run(id, id, `${id}@example.test`);
  const team = db.createTeam("owner", "Team");
  const site = db.createSite("owner", team.id, "segments.test", "UTC");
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

test("personal segments are private to their owner; site segments are shared but managed by editors", () => {
  const { db, site } = fixture();
  const mine = createSegment(db, "viewer", site.id, { name: "  Pricing visitors ", filters: page });
  expect(mine).toMatchObject({ name: "Pricing visitors", type: "personal", canEdit: true, createdBy: "viewer", createdByName: "viewer" });
  expect(listSegments(db, "owner", site.id)).toEqual([]);
  expect(status(() => segmentFilters(db, "owner", site.id, mine.id))).toBe(404);
  expect(segmentFilters(db, "viewer", site.id, mine.id)).toEqual(page as never);
  expect(status(() => updateSegment(db, "owner", site.id, mine.id, { name: "Taken" }))).toBe(404);
  expect(status(() => deleteSegment(db, "owner", site.id, mine.id))).toBe(404);

  // Viewers and guests with a viewer grant cannot create, share, edit or delete site segments.
  expect(status(() => createSegment(db, "viewer", site.id, { name: "Shared", type: "site", filters: page }))).toBe(403);
  expect(status(() => createSegment(db, "guest", site.id, { name: "Shared", type: "site", filters: page }))).toBe(403);
  expect(status(() => updateSegment(db, "viewer", site.id, mine.id, { type: "site" }))).toBe(403);
  const shared = createSegment(db, "editor", site.id, { name: "Shared", type: "site", filters: page });
  expect(listSegments(db, "viewer", site.id).map((s) => [s.name, s.type, s.canEdit])).toEqual([["Shared", "site", false], ["Pricing visitors", "personal", true]]);
  expect(listSegments(db, "owner", site.id).map((s) => [s.name, s.canEdit])).toEqual([["Shared", true]]);
  expect(status(() => updateSegment(db, "viewer", site.id, shared.id, { name: "Mine now" }))).toBe(403);
  expect(status(() => deleteSegment(db, "guest", site.id, shared.id))).toBe(403);
  expect(segmentFilters(db, "guest", site.id, shared.id)).toEqual(page as never);
  expect(segmentFilters(db, null, site.id, shared.id)).toEqual(page as never);

  // A guest with a site editor grant manages site segments.
  saveSiteMember(db, "owner", site.id, { email: "guest@example.test", role: "editor" });
  expect(updateSegment(db, "guest", site.id, shared.id, { name: "Renamed", filters: [{ dimension: "country", operator: "is", values: ["CN"] }] }))
    .toMatchObject({ name: "Renamed", type: "site", canEdit: true, filters: [{ dimension: "country" }] });
  // Taking a site segment private makes it the actor's personal segment.
  expect(updateSegment(db, "owner", site.id, shared.id, { type: "personal" })).toMatchObject({ type: "personal", canEdit: true });
  expect(listSegments(db, "guest", site.id)).toEqual([]);
  expect(deleteSegment(db, "owner", site.id, shared.id)).toEqual({ deleted: true });
  expect(status(() => segmentFilters(db, "owner", site.id, shared.id))).toBe(404);
  // Outsiders see no site at all.
  expect(status(() => listSegments(db, "other", site.id))).toBe(404);
  expect(status(() => createSegment(db, "other", site.id, { name: "X", filters: page }))).toBe(404);
});

test("segment input is validated like report filters and names are unique per scope", () => {
  const { db, site } = fixture();
  for (const bad of [
    { name: "", filters: page },
    { name: "x".repeat(101), filters: page },
    { name: "Empty", filters: [] },
    { name: "Nested", filters: [{ dimension: "segment", operator: "is", values: ["abc"] }] },
    { name: "Bad", filters: [{ dimension: "nope", operator: "is", values: ["x"] }] },
    { name: "Too many", filters: Array.from({ length: 13 }, () => page[0]) },
    { name: "Type", type: "team", filters: page },
    { name: "Extra", filters: page, siteId: "x" },
  ]) expect(status(() => createSegment(db, "owner", site.id, bad))).toBe(400);
  createSegment(db, "owner", site.id, { name: "Paid", filters: page });
  expect(status(() => createSegment(db, "owner", site.id, { name: "PAID", filters: page }))).toBe(409);
  // Another member, and the shared scope, may reuse the name.
  createSegment(db, "editor", site.id, { name: "paid", filters: page });
  const shared = createSegment(db, "owner", site.id, { name: "Paid", type: "site", filters: page });
  expect(status(() => createSegment(db, "editor", site.id, { name: "paid", type: "site", filters: page }))).toBe(409);
  expect(status(() => updateSegment(db, "editor", site.id, shared.id, { type: "personal" }))).toBe(409);
});

test("removed members and revoked guests lose personal segments; site segments stay with the site", () => {
  const { db, team, site } = fixture();
  createSegment(db, "viewer", site.id, { name: "Viewer", filters: page });
  createSegment(db, "guest", site.id, { name: "Guest", filters: page });
  createSegment(db, "editor", site.id, { name: "Editor personal", filters: page });
  const shared = createSegment(db, "editor", site.id, { name: "Editor shared", type: "site", filters: page });
  const owners = () => db.sqlite.query<{ owner: string | null }, []>("SELECT owner_id owner FROM segments ORDER BY name").all().map((r) => r.owner);
  expect(owners()).toEqual(["editor", null, "guest", "viewer"]);

  removeSiteMember(db, "owner", site.id, "guest");
  db.sqlite.query("DELETE FROM memberships WHERE team_id=? AND user_id='viewer'").run(team.id);
  db.sqlite.query("UPDATE memberships SET role='guest' WHERE team_id=? AND user_id='editor'").run(team.id);
  expect(owners()).toEqual([null]);
  // Rejoining does not bring an old personal segment back.
  db.sqlite.query("INSERT INTO memberships(team_id,user_id,role,created_at) VALUES (?,?,?,0)").run(team.id, "viewer", "viewer");
  expect(listSegments(db, "viewer", site.id).map((s) => s.id)).toEqual([shared.id]);
  // Deleting the creator keeps a site segment, and the site takes its segments with it.
  db.sqlite.query("DELETE FROM site_grants WHERE user_id='editor'").run();
  db.sqlite.query("DELETE FROM memberships WHERE user_id='editor'").run();
  db.sqlite.query("DELETE FROM user WHERE id='editor'").run();
  expect(listSegments(db, "owner", site.id)).toMatchObject([{ id: shared.id, createdBy: null, createdByName: null }]);
  db.sqlite.query("DELETE FROM site_domains WHERE site_id=?").run(site.id);
  db.sqlite.query("DELETE FROM site_preferences WHERE site_id=?").run(site.id);
  db.sqlite.query("DELETE FROM sites WHERE id=?").run(site.id);
  expect(db.sqlite.query("SELECT count(*) n FROM segments").get()).toEqual({ n: 0 });
});

test("each scope keeps at most 100 segments per site", () => {
  const { db, site } = fixture();
  const insert = db.sqlite.query("INSERT INTO segments(id,site_id,type,owner_id,created_by,name,filters,created_at,updated_at) VALUES (?,?,'personal','viewer','viewer',?,'[]',0,0)");
  for (let i = 0; i < 100; i++) insert.run(crypto.randomUUID(), site.id, `s${i}`);
  expect(status(() => createSegment(db, "viewer", site.id, { name: "One more", filters: page }))).toBe(409);
  expect(createSegment(db, "owner", site.id, { name: "One more", filters: page }).type).toBe("personal");
});
