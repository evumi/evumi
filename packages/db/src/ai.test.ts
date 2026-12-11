import { expect, test } from "bun:test";
import { ControlDatabase, consumeAiRequest, refundAiRequest, setTeamAiEnabled, teamAiEnabled, teamAiSettings, aiAssistantMigration } from "./index";

function fixture() {
  const db = new ControlDatabase(":memory:");
  for (const id of ["owner", "admin", "viewer"]) db.sqlite.query("INSERT INTO user(id,name,email,email_verified,created_at,updated_at) VALUES (?,?,?,0,1,1)").run(id, id, `${id}@t.test`);
  const team = db.createTeam("owner", "Team");
  for (const [id, role] of [["admin", "admin"], ["viewer", "viewer"]] as const) db.sqlite.query("INSERT INTO memberships(team_id,user_id,role,created_at) VALUES (?,?,?,1)").run(team.id, id, role);
  return { db, team };
}

test("the assistant is off for a team until an owner or administrator turns it on", () => {
  const { db, team } = fixture();
  expect(teamAiEnabled(db, team.id)).toBe(false);
  expect(teamAiSettings(db, "viewer", team.id)).toEqual({ enabled: false, canManage: false });
  expect(() => setTeamAiEnabled(db, "viewer", team.id, true)).toThrow("Team administrator access required");
  expect(() => setTeamAiEnabled(db, "owner", team.id, "yes")).toThrow("true or false");
  expect(setTeamAiEnabled(db, "admin", team.id, true)).toEqual({ enabled: true, canManage: true });
  expect(teamAiSettings(db, "viewer", team.id).enabled).toBe(true);
  expect(setTeamAiEnabled(db, "owner", team.id, false).enabled).toBe(false);
  expect(() => teamAiSettings(db, "stranger", team.id)).toThrow("Team not found");
});

test("the migration is idempotent", () => {
  const { db, team } = fixture();
  setTeamAiEnabled(db, "owner", team.id, true);
  aiAssistantMigration(db.sqlite);
  aiAssistantMigration(db.sqlite);
  expect(teamAiEnabled(db, team.id)).toBe(true);
});

test("the daily cap counts per member and UTC day, and 0 means no cap", () => {
  const { db } = fixture();
  const day1 = Date.parse("2026-12-11T10:00:00Z"), day2 = Date.parse("2026-12-12T00:00:01Z");
  expect(consumeAiRequest(db, "owner", 2, day1)).toBe(true);
  expect(consumeAiRequest(db, "owner", 2, day1)).toBe(true);
  expect(consumeAiRequest(db, "owner", 2, day1)).toBe(false);
  expect(consumeAiRequest(db, "viewer", 2, day1)).toBe(true);
  expect(consumeAiRequest(db, "owner", 2, day2)).toBe(true);
  for (let i = 0; i < 5; i++) expect(consumeAiRequest(db, "admin", 0, day1)).toBe(true);
});

test("refundAiRequest restores a reserved slot, clamps at zero, and ignores other days", () => {
  const { db } = fixture();
  const day1 = Date.parse("2026-12-11T10:00:00Z");
  expect(consumeAiRequest(db, "owner", 1, day1)).toBe(true);
  expect(consumeAiRequest(db, "owner", 1, day1)).toBe(false);
  refundAiRequest(db, "owner", "2026-12-10");
  expect(consumeAiRequest(db, "owner", 1, day1)).toBe(false);
  refundAiRequest(db, "owner", day1);
  expect(consumeAiRequest(db, "owner", 1, day1)).toBe(true);
  refundAiRequest(db, "owner", "2026-12-11");
  refundAiRequest(db, "owner", "2026-12-11");
  const row = db.sqlite.query<{ requests: number }, [string, string]>("SELECT requests FROM ai_usage WHERE user_id=? AND day=?").get("owner", "2026-12-11");
  expect(row?.requests).toBe(0);
});
