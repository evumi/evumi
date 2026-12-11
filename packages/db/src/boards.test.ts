import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HttpError, boardLimits } from "@evumi/shared";
import {
  ControlDatabase, boardsVersion, createBoard, createSegment, deleteBoard, deleteSegment, duplicateBoard, getBoard, listBoards,
  removeSiteMember, saveSiteMember, setTeamTwoFactorRequirement, updateBoard,
} from "./index";

/** A team with two sites; the guest holds a viewer grant on the first site only. */
function fixture() {
  const db = new ControlDatabase(":memory:");
  for (const id of ["owner", "editor", "viewer", "guest", "other"])
    db.sqlite.query("INSERT INTO user(id,name,email,created_at,updated_at) VALUES (?,?,?,0,0)").run(id, id, `${id}@example.test`);
  const team = db.createTeam("owner", "Team");
  const site = db.createSite("owner", team.id, "one.test", "UTC"), hidden = db.createSite("owner", team.id, "two.test", "UTC");
  const add = db.sqlite.query("INSERT INTO memberships(team_id,user_id,role,created_at) VALUES (?,?,?,0)");
  add.run(team.id, "viewer", "viewer");
  add.run(team.id, "editor", "editor");
  saveSiteMember(db, "owner", site.id, { email: "guest@example.test", role: "viewer" });
  const elsewhere = db.createTeam("other", "Elsewhere"), foreign = db.createSite("other", elsewhere.id, "foreign.test", "UTC");
  return { db, team, site, hidden, elsewhere, foreign };
}
const metric = (id: string, siteId: string, extra: Record<string, unknown> = {}) => ({ id, kind: "metric", title: "", w: 3, h: "s", siteId, metric: "visitors", ...extra });
const definition = (...widgets: unknown[]) => ({ range: { period: "7d" }, widgets });
const refusal = (run: () => unknown) => {
  try { run(); } catch (error) { return error instanceof HttpError ? { status: error.status, code: error.code, message: error.message } : { status: 500, code: "", message: String(error) }; }
  return { status: 200, code: "", message: "" };
};
const status = (run: () => unknown) => refusal(run).status;

test("the boards migration is idempotent and replays on an installation without the table", () => {
  const dir = mkdtempSync(join(tmpdir(), "evumi-boards-")), path = join(dir, "control.sqlite");
  try {
    let db = new ControlDatabase(path);
    // The previous release: no table, no trigger and no ledger entry.
    db.sqlite.exec(`DROP TRIGGER membership_removed_boards; DROP TABLE boards; DELETE FROM schema_migrations WHERE version=${boardsVersion};`);
    db.close();
    for (let attempt = 0; attempt < 2; attempt++) {
      db = new ControlDatabase(path);
      expect(db.sqlite.query("SELECT count(*) n FROM boards").get()).toEqual({ n: 0 });
      expect(db.sqlite.query("SELECT name FROM sqlite_master WHERE type='trigger' AND name='membership_removed_boards'").get()).toEqual({ name: "membership_removed_boards" });
      // A partially applied upgrade (table present, ledger row missing) replays cleanly.
      db.sqlite.exec(`DELETE FROM schema_migrations WHERE version=${boardsVersion};`);
      db.close();
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("personal boards are private; team boards are shared and managed by editors", () => {
  const { db, team, site } = fixture();
  const mine = createBoard(db, "viewer", team.id, { name: "  My numbers ", definition: definition(metric("a", site.id)) });
  expect(mine).toMatchObject({ name: "My numbers", visibility: "personal", canEdit: true, createdBy: "viewer", createdByName: "viewer", version: 1, widgetCount: 1 });
  expect(listBoards(db, "owner", team.id)).toEqual([]);
  for (const who of ["owner", "editor", "guest", "other"]) {
    expect(status(() => getBoard(db, who, mine.id))).toBe(404);
    expect(status(() => updateBoard(db, who, mine.id, { version: 1, name: "Taken" }))).toBe(404);
    expect(status(() => duplicateBoard(db, who, mine.id, {}))).toBe(404);
    expect(status(() => deleteBoard(db, who, mine.id))).toBe(404);
  }

  // Viewers and guests keep personal boards but cannot create, share, change or delete team boards.
  expect(createBoard(db, "guest", team.id, { name: "Guest board" })).toMatchObject({ visibility: "personal", canEdit: true });
  for (const who of ["viewer", "guest"])
    expect(refusal(() => createBoard(db, who, team.id, { name: "Shared", visibility: "team" }))).toMatchObject({ status: 403 });
  expect(status(() => updateBoard(db, "viewer", mine.id, { version: 1, visibility: "team" }))).toBe(403);
  const shared = createBoard(db, "editor", team.id, { name: "Shared", visibility: "team", definition: definition(metric("a", site.id)) });
  expect(shared).toMatchObject({ visibility: "team", canEdit: true });
  expect(listBoards(db, "viewer", team.id).map((b) => [b.name, b.visibility, b.canEdit])).toEqual([["Shared", "team", false], ["My numbers", "personal", true]]);
  expect(listBoards(db, "guest", team.id).map((b) => [b.name, b.canEdit])).toEqual([["Shared", false], ["Guest board", true]]);
  expect(listBoards(db, "owner", team.id).map((b) => [b.name, b.canEdit])).toEqual([["Shared", true]]);
  for (const who of ["viewer", "guest"]) {
    expect(getBoard(db, who, shared.id)).toMatchObject({ name: "Shared", canEdit: false });
    expect(status(() => updateBoard(db, who, shared.id, { version: 1, name: "Mine now" }))).toBe(403);
    expect(status(() => updateBoard(db, who, shared.id, { version: 1, visibility: "personal" }))).toBe(403);
    expect(status(() => deleteBoard(db, who, shared.id))).toBe(403);
    expect(status(() => duplicateBoard(db, who, shared.id, { visibility: "team" }))).toBe(403);
  }
  // Outsiders learn nothing about the team or its boards.
  expect(status(() => listBoards(db, "other", team.id))).toBe(404);
  expect(refusal(() => getBoard(db, "other", shared.id))).toMatchObject({ status: 404, message: "Board not found" });
  expect(status(() => createBoard(db, "other", team.id, { name: "X" }))).toBe(404);
  expect(status(() => getBoard(db, "owner", "missing"))).toBe(404);

  // Taking a team board private makes it the writer's personal board; sharing it returns it.
  const taken = updateBoard(db, "owner", shared.id, { version: 1, visibility: "personal" });
  expect(taken).toMatchObject({ visibility: "personal", canEdit: true, version: 2 });
  expect(status(() => getBoard(db, "editor", shared.id))).toBe(404);
  expect(updateBoard(db, "owner", shared.id, { version: 2, visibility: "team", name: "Shared again" })).toMatchObject({ visibility: "team", name: "Shared again", version: 3 });
  expect(getBoard(db, "viewer", shared.id).name).toBe("Shared again");
  expect(deleteBoard(db, "editor", shared.id)).toEqual({ deleted: true });
  expect(status(() => getBoard(db, "owner", shared.id))).toBe(404);
  expect(deleteBoard(db, "viewer", mine.id)).toEqual({ deleted: true });
});

test("a board shows each reader only the sites they may open", () => {
  const { db, team, site, hidden, foreign } = fixture();
  const board = createBoard(db, "owner", team.id, {
    name: "Overview", visibility: "team",
    definition: definition(metric("a", site.id), metric("b", hidden.id), { id: "n", kind: "note", w: 6, h: "s", text: "Hello" }),
  });
  expect(board.sites.map((s) => s.domain).sort()).toEqual(["one.test", "two.test"]);
  expect(board.unavailableSites).toEqual({});

  // The guest's grant covers one site: the other is named nowhere in the response.
  const guest = getBoard(db, "guest", board.id);
  expect(guest.sites.map((s) => s.domain)).toEqual(["one.test"]);
  expect(guest.unavailableSites).toEqual({ [hidden.id]: "no_access" });
  expect(JSON.stringify(guest)).not.toContain("two.test");
  expect(guest.definition.widgets).toHaveLength(3);

  // A widget cannot point at another team's site, or at a site the writer cannot open.
  expect(refusal(() => updateBoard(db, "owner", board.id, { version: 1, definition: definition(metric("a", foreign.id)) })).message).toContain("cannot open");
  expect(refusal(() => createBoard(db, "guest", team.id, { name: "Peek", definition: definition(metric("a", hidden.id)) })).message).toContain("cannot open");
  expect(refusal(() => createBoard(db, "owner", team.id, { name: "Ghost", definition: definition(metric("a", "no-such-site")) })).message).toContain("cannot open");

  // A deleted site leaves the board usable; its widget stays where it was and can be saved around.
  db.sqlite.query("DELETE FROM site_domains WHERE site_id=?").run(hidden.id);
  db.sqlite.query("DELETE FROM sites WHERE id=?").run(hidden.id);
  const after = getBoard(db, "owner", board.id);
  expect(after.unavailableSites).toEqual({ [hidden.id]: "removed" });
  expect(getBoard(db, "guest", board.id).unavailableSites).toEqual({ [hidden.id]: "removed" });
  const saved = updateBoard(db, "owner", board.id, { version: 1, definition: definition(metric("b", hidden.id, { title: "Renamed" }), metric("a", site.id)) });
  expect(saved.definition.widgets.map((w) => w.id)).toEqual(["b", "a"]);
  // Re-pointing a new widget at the removed site is refused.
  expect(status(() => updateBoard(db, "owner", board.id, { version: 2, definition: definition(metric("c", hidden.id)) }))).toBe(400);
});

test("saving checks the loaded version and the limits", () => {
  const { db, team, site } = fixture();
  const board = createBoard(db, "owner", team.id, { name: "A", visibility: "team" });
  expect(updateBoard(db, "editor", board.id, { version: 1, definition: definition(metric("a", site.id)) })).toMatchObject({ version: 2, widgetCount: 1 });
  // The owner still holds version 1: their save must not overwrite the editor's.
  expect(refusal(() => updateBoard(db, "owner", board.id, { version: 1, name: "Stale" }))).toEqual({ status: 409, code: "request_error", message: "This board changed. Reload before saving." });
  expect(getBoard(db, "owner", board.id)).toMatchObject({ name: "A", version: 2 });
  expect(status(() => updateBoard(db, "owner", board.id, { name: "No version" }))).toBe(400);
  expect(status(() => updateBoard(db, "owner", board.id, { version: 2, definition: { widgets: "x" } }))).toBe(400);

  const insert = db.sqlite.query("INSERT INTO boards(id,team_id,visibility,owner_id,name,definition,created_at,updated_at) VALUES (?,?,?,?,?,?,0,0)");
  for (let i = 1; i < boardLimits.teamBoards; i++) insert.run(`team-${i}`, team.id, "team", null, `Team ${i}`, '{"range":{"period":"28d"},"widgets":[]}');
  expect(refusal(() => createBoard(db, "owner", team.id, { name: "One too many", visibility: "team" }))).toMatchObject({ status: 409 });
  for (let i = 0; i < boardLimits.personalBoards; i++) insert.run(`mine-${i}`, team.id, "personal", "viewer", `Mine ${i}`, '{"range":{"period":"28d"},"widgets":[]}');
  expect(refusal(() => createBoard(db, "viewer", team.id, { name: "One too many" }))).toMatchObject({ status: 409 });
  // A full team list also refuses sharing or copying one more into it; personal space is separate.
  const personal = createBoard(db, "owner", team.id, { name: "Personal" });
  expect(status(() => updateBoard(db, "owner", personal.id, { version: 1, visibility: "team" }))).toBe(409);
  expect(status(() => duplicateBoard(db, "owner", board.id, { visibility: "team" }))).toBe(409);
  expect(duplicateBoard(db, "owner", board.id, {})).toMatchObject({ name: "A (copy)", visibility: "personal", version: 1 });
});

test("segments on a board must be usable by its readers", () => {
  const { db, team, site } = fixture();
  const page = [{ dimension: "page", operator: "is", values: ["/pricing"] }];
  const personal = createSegment(db, "owner", site.id, { name: "Mine", filters: page });
  const shared = createSegment(db, "owner", site.id, { name: "Shared", type: "site", filters: page });
  const others = createSegment(db, "editor", site.id, { name: "Editor's", filters: page });
  const withSegment = (id: string, widget = "a") => definition(metric(widget, site.id, { filters: [{ dimension: "segment", operator: "is", values: [id] }] }));

  expect(refusal(() => createBoard(db, "owner", team.id, { name: "T", visibility: "team", definition: withSegment(personal.id) })).message).toContain("personal segment");
  expect(refusal(() => createBoard(db, "owner", team.id, { name: "P", definition: withSegment(others.id) })).message).toContain("no longer exists");
  expect(refusal(() => createBoard(db, "owner", team.id, { name: "P", definition: withSegment("missing") })).message).toContain("no longer exists");
  const mine = createBoard(db, "owner", team.id, { name: "P", definition: withSegment(personal.id) });
  // Sharing the board would hand readers a segment they cannot apply.
  expect(refusal(() => updateBoard(db, "owner", mine.id, { version: 1, visibility: "team" })).message).toContain("personal segment");
  const team1 = createBoard(db, "owner", team.id, { name: "T", visibility: "team", definition: withSegment(shared.id) });

  // A deleted segment does not block later saves of the widget that used it.
  deleteSegment(db, "owner", site.id, shared.id);
  expect(updateBoard(db, "editor", team1.id, { version: 1, name: "Still saves", definition: withSegment(shared.id) })).toMatchObject({ version: 2 });
  expect(status(() => updateBoard(db, "editor", team1.id, { version: 2, definition: withSegment(shared.id, "new-widget") }))).toBe(400);

  // A copy drops what its new owner could not use.
  const copy = duplicateBoard(db, "editor", team1.id, { name: "Copy" });
  expect(copy.definition.widgets).toEqual([expect.objectContaining({ id: "a", filters: [] })]);
});

test("a copy leaves out widgets of sites its owner cannot open", () => {
  const { db, team, site, hidden } = fixture();
  const board = createBoard(db, "owner", team.id, { name: "Overview", visibility: "team", definition: definition(metric("a", site.id), metric("b", hidden.id)) });
  const copy = duplicateBoard(db, "guest", board.id, { name: "My copy" });
  expect(copy).toMatchObject({ name: "My copy", visibility: "personal", canEdit: true, createdBy: "guest" });
  expect(copy.definition.widgets.map((w) => w.id)).toEqual(["a"]);
  expect(copy.unavailableSites).toEqual({});
  expect(refusal(() => duplicateBoard(db, "guest", board.id, { teamId: "x" })).message).toContain("Unknown board field");
});

test("a team's two-factor requirement refuses a member who has not enrolled", () => {
  const { db, team, site } = fixture();
  const shared = createBoard(db, "owner", team.id, { name: "Shared", visibility: "team", definition: definition(metric("a", site.id)) });
  const mine = createBoard(db, "viewer", team.id, { name: "Mine" });
  db.sqlite.query("UPDATE user SET two_factor_enabled=1 WHERE id='owner'").run();
  setTeamTwoFactorRequirement(db, "owner", team.id, true);
  for (const run of [
    () => listBoards(db, "viewer", team.id), () => getBoard(db, "viewer", shared.id), () => getBoard(db, "viewer", mine.id),
    () => createBoard(db, "viewer", team.id, { name: "New" }), () => updateBoard(db, "viewer", mine.id, { version: 1, name: "Renamed" }),
    () => duplicateBoard(db, "viewer", shared.id, {}), () => deleteBoard(db, "viewer", mine.id),
  ]) expect(refusal(run)).toMatchObject({ status: 403, code: "two_factor_required" });
  expect(getBoard(db, "owner", shared.id).name).toBe("Shared");
  // Enrolling restores the member's boards as they were.
  db.sqlite.query("UPDATE user SET two_factor_enabled=1 WHERE id='viewer'").run();
  expect(listBoards(db, "viewer", team.id).map((b) => b.name)).toEqual(["Shared", "Mine"]);
});

test("personal boards leave with their owner's membership or account; team boards stay", () => {
  const { db, team, site } = fixture();
  const shared = createBoard(db, "editor", team.id, { name: "Shared", visibility: "team" });
  createBoard(db, "editor", team.id, { name: "Editor's own" });
  createBoard(db, "guest", team.id, { name: "Guest's own", definition: definition(metric("a", site.id)) });
  createBoard(db, "viewer", team.id, { name: "Viewer's own" });
  const names = () => db.sqlite.query<{ name: string }, []>("SELECT name FROM boards ORDER BY name").all().map((row) => row.name);
  expect(names()).toEqual(["Editor's own", "Guest's own", "Shared", "Viewer's own"]);

  // Removing a guest's last site grant removes the guest membership, and with it their boards.
  removeSiteMember(db, "owner", site.id, "guest");
  expect(names()).toEqual(["Editor's own", "Shared", "Viewer's own"]);
  db.sqlite.query("DELETE FROM memberships WHERE team_id=? AND user_id='editor'").run(team.id);
  expect(names()).toEqual(["Shared", "Viewer's own"]);
  // The board its former editor created stays, without a dangling author.
  db.sqlite.query("DELETE FROM user WHERE id='editor'").run();
  expect(getBoard(db, "owner", shared.id)).toMatchObject({ name: "Shared", createdBy: null, createdByName: null });
  db.sqlite.query("DELETE FROM memberships WHERE user_id='viewer'").run();
  db.sqlite.query("DELETE FROM user WHERE id='viewer'").run();
  expect(names()).toEqual(["Shared"]);
});

test("no_access site widgets are redacted in getBoard and cannot be mutated or probed in updateBoard", () => {
  const { db, team, site, hidden } = fixture();
  const insertFunnel = (id: string, siteId: string, archived = 0) =>
    db.sqlite
      .query("INSERT INTO funnels(id,site_id,name,version,archived,created_at) VALUES (?,?,?,1,?,0)")
      .run(id, siteId, `Funnel ${id}`, archived);
  insertFunnel("f-hidden", hidden.id);
  insertFunnel("f-site", site.id);
  const hiddenPersonalSegment = createSegment(db, "owner", hidden.id, {
    name: "Owner Secret",
    filters: [{ dimension: "page", operator: "is", values: ["/vip"] }],
  });

  // 1) Team board with sensitive breakdown + funnel widgets on hidden site.
  const teamBoard = createBoard(db, "owner", team.id, {
    name: "Exec",
    visibility: "team",
    definition: definition(
      metric("a", site.id),
      {
        id: "b",
        kind: "breakdown",
        title: "Secret two.test breakdown",
        w: 6,
        h: "m",
        siteId: hidden.id,
        dimension: "prop:secret_plan",
        limit: 9,
        filters: [{ dimension: "page", operator: "is", values: ["/internal-admin"] }],
      },
      {
        id: "f",
        kind: "funnel",
        title: "Secret revenue funnel",
        w: 6,
        h: "m",
        siteId: hidden.id,
        funnelId: "f-hidden",
        filters: [{ dimension: "country", operator: "is", values: ["US"] }],
      },
    ),
  });
  const guestView = getBoard(db, "guest", teamBoard.id);
  expect(guestView.unavailableSites).toEqual({ [hidden.id]: "no_access" });
  const serialized = JSON.stringify(guestView);
  expect(serialized).not.toContain("Secret two.test");
  expect(serialized).not.toContain("secret_plan");
  expect(serialized).not.toContain("/internal-admin");
  expect(serialized).not.toContain("Secret revenue funnel");
  expect(serialized).not.toContain("f-hidden");
  expect(guestView.definition.widgets[1]).toMatchObject({ id: "b", kind: "breakdown", title: "", dimension: "page", filters: [] });
  expect(guestView.definition.widgets[2]).toMatchObject({ id: "f", kind: "funnel", title: "", funnelId: "", filters: [] });

  // 2) Revoked-site widget on a personal board: unchanged functional config is allowed,
  //    but mutating config or probing segments on the unauthorized site is rejected without oracle leaks.
  saveSiteMember(db, "owner", hidden.id, { email: "guest@example.test", role: "viewer" });
  const personal = createBoard(db, "guest", team.id, {
    name: "Guest Personal",
    definition: definition(metric("ok", site.id), metric("revoked", hidden.id)),
  });
  removeSiteMember(db, "owner", hidden.id, "guest");
  // Saving while leaving the revoked widget functionally unchanged succeeds.
  const kept = updateBoard(db, "guest", personal.id, {
    version: 1,
    definition: definition(metric("ok", site.id, { metric: "pageviews" }), metric("revoked", hidden.id)),
  });
  expect(kept.version).toBe(2);
  // Mutating the revoked widget's metric or filters fails with "cannot open" (never probes segmentOf!).
  expect(
    refusal(() =>
      updateBoard(db, "guest", personal.id, {
        version: 2,
        definition: definition(metric("revoked", hidden.id, { metric: "pageviews" })),
      }),
    ),
  ).toMatchObject({ status: 400, message: "A widget refers to a site you cannot open in this team" });
  expect(
    refusal(() =>
      updateBoard(db, "guest", personal.id, {
        version: 2,
        definition: definition(
          metric("revoked", hidden.id, {
            filters: [{ dimension: "segment", operator: "is", values: [hiddenPersonalSegment.id] }],
          }),
        ),
      }),
    ),
  ).toMatchObject({ status: 400, message: "A widget refers to a site you cannot open in this team" });
});

test("funnel widgets validate that funnelId belongs to widget.siteId and is active", () => {
  const { db, team, site, hidden } = fixture();
  const insertFunnel = (id: string, siteId: string, archived = 0) =>
    db.sqlite
      .query("INSERT INTO funnels(id,site_id,name,version,archived,created_at) VALUES (?,?,?,1,?,0)")
      .run(id, siteId, `Funnel ${id}`, archived);
  insertFunnel("f-site", site.id, 0);
  insertFunnel("f-archived", site.id, 1);
  insertFunnel("f-other", hidden.id, 0);
  const funnelWidget = (id: string, siteId: string, funnelId: string) => ({
    id, kind: "funnel", title: "", w: 6, h: "m", siteId, funnelId, filters: [],
  });

  // Cross-site funnel, nonexistent funnel, and archived funnel are rejected.
  expect(status(() => createBoard(db, "owner", team.id, { name: "Bad1", definition: definition(funnelWidget("w", site.id, "f-other")) }))).toBe(400);
  expect(status(() => createBoard(db, "owner", team.id, { name: "Bad2", definition: definition(funnelWidget("w", site.id, "missing")) }))).toBe(400);
  expect(status(() => createBoard(db, "owner", team.id, { name: "Bad3", definition: definition(funnelWidget("w", site.id, "f-archived")) }))).toBe(400);

  // Matching site's active funnel succeeds; archiving it later still lets unchanged widget save.
  const ok = createBoard(db, "owner", team.id, { name: "Good", definition: definition(funnelWidget("w", site.id, "f-site")) });
  db.sqlite.query("UPDATE funnels SET archived=1 WHERE id='f-site'").run();
  expect(updateBoard(db, "owner", ok.id, { version: 1, name: "Still saves", definition: definition(funnelWidget("w", site.id, "f-site")) }).version).toBe(2);
  // Adding a new widget pointing to that now-archived funnel is refused.
  expect(status(() => updateBoard(db, "owner", ok.id, { version: 2, definition: definition(funnelWidget("w2", site.id, "f-site")) }))).toBe(400);
});

test("round-tripping redacted no_access widgets preserves stored config and title on saveDefaultRange, resize, reorder, delete, and rejects tampering", () => {
  const { db, team, site, hidden } = fixture();
  db.sqlite
    .query("INSERT INTO funnels(id,site_id,name,version,archived,created_at) VALUES (?,?,?,1,0,0)")
    .run("f-hidden", hidden.id, "Hidden Funnel");
  // Guest initially has access to both sites and creates a personal board with titled/filtered/breakdown/funnel widgets.
  saveSiteMember(db, "owner", hidden.id, { email: "guest@example.test", role: "viewer" });
  const personal = createBoard(db, "guest", team.id, {
    name: "Guest Mixed Board",
    definition: definition(
      metric("open-m", site.id, { title: "Open Visitors" }),
      metric("hid-m", hidden.id, { title: "Secret Metric Title" }),
      {
        id: "hid-b",
        kind: "breakdown",
        title: "Secret Breakdown",
        w: 6,
        h: "m",
        siteId: hidden.id,
        dimension: "prop:secret_plan",
        limit: 15,
        filters: [{ dimension: "page", operator: "is", values: ["/vip"] }],
      },
      {
        id: "hid-f",
        kind: "funnel",
        title: "Secret Funnel",
        w: 6,
        h: "m",
        siteId: hidden.id,
        funnelId: "f-hidden",
        filters: [{ dimension: "country", operator: "is", values: ["US"] }],
      },
    ),
  });
  // Revoke guest's access to `hidden`: getBoard now returns redacted shapes.
  removeSiteMember(db, "owner", hidden.id, "guest");
  const loaded = getBoard(db, "guest", personal.id);
  expect(loaded.unavailableSites).toEqual({ [hidden.id]: "no_access" });
  expect(loaded.definition.widgets[1]).toMatchObject({ id: "hid-m", title: "", filters: [] });
  expect(loaded.definition.widgets[2]).toMatchObject({ id: "hid-b", title: "", dimension: "page", limit: 15, filters: [] });
  expect(loaded.definition.widgets[3]).toMatchObject({ id: "hid-f", title: "", funnelId: "", filters: [] });

  // 1) saveDefaultRange: sending back the exact redacted definition with a new range succeeds
  //    without wiping stored title, filters, breakdown dimension, or funnelId!
  const rangeSaved = updateBoard(db, "guest", personal.id, {
    version: loaded.version,
    definition: { ...loaded.definition, range: { period: "28d" } },
  });
  expect(rangeSaved.version).toBe(2);
  expect(rangeSaved.definition.range).toEqual({ period: "28d" });
  // Verify stored JSON directly (what gets revealed again if access is restored).
  const storedAfterRange = JSON.parse(
    db.sqlite.query<{ definition: string }, [string]>("SELECT definition FROM boards WHERE id=?").get(personal.id)!.definition,
  );
  expect(storedAfterRange.widgets[1]).toMatchObject({ id: "hid-m", title: "Secret Metric Title" });
  expect(storedAfterRange.widgets[2]).toMatchObject({
    id: "hid-b",
    title: "Secret Breakdown",
    dimension: "prop:secret_plan",
    limit: 15,
    filters: [{ dimension: "page", operator: "is", values: ["/vip"] }],
  });
  expect(storedAfterRange.widgets[3]).toMatchObject({
    id: "hid-f",
    title: "Secret Funnel",
    funnelId: "f-hidden",
    filters: [{ dimension: "country", operator: "is", values: ["US"] }],
  });

  // 2) Resizing and reordering redacted widgets preserves stored config + title while applying layout changes.
  const [openM, hidM, hidB, hidF] = rangeSaved.definition.widgets;
  const reordered = updateBoard(db, "guest", personal.id, {
    version: rangeSaved.version,
    definition: {
      range: rangeSaved.definition.range,
      widgets: [
        { ...hidF!, w: 12, h: "l" },
        { ...hidB!, w: 8, h: "s" },
        { ...hidM!, w: 4, h: "m" },
        openM!,
      ],
    },
  });
  expect(reordered.version).toBe(3);
  const storedAfterLayout = JSON.parse(
    db.sqlite.query<{ definition: string }, [string]>("SELECT definition FROM boards WHERE id=?").get(personal.id)!.definition,
  );
  expect(storedAfterLayout.widgets.map((w: { id: string; w: number; h: string }) => [w.id, w.w, w.h])).toEqual([
    ["hid-f", 12, "l"],
    ["hid-b", 8, "s"],
    ["hid-m", 4, "m"],
    ["open-m", 3, "s"],
  ]);
  expect(storedAfterLayout.widgets[0]).toMatchObject({ id: "hid-f", title: "Secret Funnel", funnelId: "f-hidden" });
  expect(storedAfterLayout.widgets[1]).toMatchObject({ id: "hid-b", title: "Secret Breakdown", dimension: "prop:secret_plan" });
  expect(storedAfterLayout.widgets[2]).toMatchObject({ id: "hid-m", title: "Secret Metric Title" });

  // 3) Tampering with functional fields of redacted widgets or adding a new widget for the hidden site is rejected with 400 "cannot open".
  const [rF, rB, rM, rOpen] = reordered.definition.widgets;
  expect(
    refusal(() =>
      updateBoard(db, "guest", personal.id, {
        version: reordered.version,
        definition: {
          range: reordered.definition.range,
          widgets: [{ ...rB!, dimension: "country" }, rOpen!],
        },
      }),
    ),
  ).toMatchObject({ status: 400, message: "A widget refers to a site you cannot open in this team" });
  expect(
    refusal(() =>
      updateBoard(db, "guest", personal.id, {
        version: reordered.version,
        definition: {
          range: reordered.definition.range,
          widgets: [{ ...rF!, filters: [{ dimension: "page", operator: "is", values: ["/probe"] }] }, rOpen!],
        },
      }),
    ),
  ).toMatchObject({ status: 400, message: "A widget refers to a site you cannot open in this team" });
  expect(
    refusal(() =>
      updateBoard(db, "guest", personal.id, {
        version: reordered.version,
        definition: {
          range: reordered.definition.range,
          widgets: [{ ...rF!, funnelId: "other-funnel" }, rOpen!],
        },
      }),
    ),
  ).toMatchObject({ status: 400, message: "A widget refers to a site you cannot open in this team" });
  expect(
    refusal(() =>
      updateBoard(db, "guest", personal.id, {
        version: reordered.version,
        definition: {
          range: reordered.definition.range,
          widgets: [{ ...rM!, metric: "pageviews" }, rOpen!],
        },
      }),
    ),
  ).toMatchObject({ status: 400, message: "A widget refers to a site you cannot open in this team" });
  expect(
    refusal(() =>
      updateBoard(db, "guest", personal.id, {
        version: reordered.version,
        definition: {
          range: reordered.definition.range,
          widgets: [rOpen!, metric("brand-new", hidden.id)],
        },
      }),
    ),
  ).toMatchObject({ status: 400, message: "A widget refers to a site you cannot open in this team" });

  // 4) Deleting no_access widgets is allowed.
  const pruned = updateBoard(db, "guest", personal.id, {
    version: reordered.version,
    definition: { range: reordered.definition.range, widgets: [rOpen!] },
  });
  expect(pruned.version).toBe(4);
  expect(pruned.definition.widgets.map((w) => w.id)).toEqual(["open-m"]);
  expect(pruned.unavailableSites).toEqual({});
});
