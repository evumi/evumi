import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ControlDatabase, saveSiteMember } from "@evumi/db";
import type { IngestQueue, ImportQueue } from "@evumi/queue";
import type { Board, BoardSummary } from "@evumi/shared";
import { createApp } from "./server";
import { ImportService } from "./services/imports";
import type { ServerConfig } from "./types";

/** The app with a signed-in owner, a team and two sites; analytics is a stub that records queries. */
async function fixture() {
  const db = new ControlDatabase(":memory:");
  const directory = mkdtempSync(join(tmpdir(), "evumi-boards-"));
  const queries: string[] = [];
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === "/health") return Response.json({ status: "ok" });
      queries.push(path);
      return Response.json({ received: true });
    },
  });
  const config: ServerConfig = {
    appUrl: "http://localhost:8787", port: 8787, sqlitePath: ":memory:", redisUrl: "redis://localhost:6379",
    analyticsUrl: `http://127.0.0.1:${upstream.port}`, analyticsPort: upstream.port!, dataDir: directory, importsDir: directory,
    authSecret: crypto.randomUUID() + crypto.randomUUID(), internalSecret: crypto.randomUUID(), trustProxy: false, allowSignup: true,
  };
  const queue = { async health() {}, async enqueue() {} } as unknown as IngestQueue;
  const imports = new ImportService(db, { async add() {}, async close() {} } as unknown as ImportQueue, directory);
  // Auth rate limits per client address; give each fixture its own.
  const peer = `198.18.${Math.floor(Math.random() * 256)}.${Math.floor(Math.random() * 256)}`;
  const app = createApp({ config, db, queue, bots: { async enqueue() { return true; } }, imports, getPeer: () => peer });
  const request = (path: string, init: RequestInit = {}) => app.handle(new Request(config.appUrl + path, init));
  const json = (body: unknown, method = "POST"): RequestInit => ({
    method, headers: { "content-type": "application/json", origin: config.appUrl }, body: JSON.stringify(body),
  });
  /** Signs a user up and returns a caller that sends their session cookie. */
  const account = async (name: string) => {
    const signup = await request("/api/auth/sign-up/email", json({ name, email: `${name.toLowerCase()}@example.test`, password: crypto.randomUUID() }));
    expect(signup.status).toBe(200);
    const cookie = signup.headers.getSetCookie().map((value) => value.split(";")[0]).join("; "), id = (await signup.json()).user.id as string;
    const call = (path: string, init: RequestInit = {}) => request(path, { ...init, headers: { cookie, ...init.headers } });
    return { id, call };
  };
  const owner = await account("Owner");
  const team = (await (await owner.call("/api/me")).json()).teams[0] as { id: string };
  const site = async (domain: string) => (await (await owner.call("/api/sites", json({ teamId: team.id, domain, timezone: "UTC" }))).json()) as { id: string };
  return {
    db, queries, request, json, account, owner, team, first: await site("one.test"), second: await site("two.test"),
    async close() {
      await imports.dispatch();
      await imports.close();
      await upstream.stop(true);
      db.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}
const metric = (id: string, siteId: string) => ({ id, kind: "metric", title: "", w: 3, h: "s", siteId, metric: "visitors" });

test("boards: members read, editors manage, guests see only their sites, outsiders see nothing", async () => {
  const f = await fixture();
  try {
    const base = `/api/teams/${f.team.id}/boards`;
    // Every board route needs a session.
    for (const [path, init] of [
      [base, {}], [base, f.json({ name: "X" })], ["/api/boards/x", {}], ["/api/boards/x", f.json({ version: 1 }, "PUT")],
      ["/api/boards/x/duplicate", f.json({})], ["/api/boards/x", { method: "DELETE", headers: { origin: "http://localhost:8787" } }],
    ] as [string, RequestInit][]) expect([path, init.method ?? "GET", (await f.request(path, init)).status]).toEqual([path, init.method ?? "GET", 401]);

    const definition = { range: { period: "7d", comparison: "previous_period" }, widgets: [metric("a", f.first.id), metric("b", f.second.id), { id: "n", kind: "note", w: 6, h: "s", text: "<script>x</script>" }] };
    const created = await f.owner.call(base, f.json({ name: "Growth", visibility: "team", definition }));
    expect(created.status).toBe(200);
    const board = await created.json() as Board;
    expect(board).toMatchObject({ name: "Growth", visibility: "team", version: 1, widgetCount: 3, canEdit: true, definition, unavailableSites: {} });
    expect(board.sites.map((site) => site.domain).sort()).toEqual(["one.test", "two.test"]);
    expect((await (await f.owner.call(base)).json() as BoardSummary[]).map((b) => [b.id, b.name, b.canEdit])).toEqual([[board.id, "Growth", true]]);
    // The list carries no definitions.
    expect(await (await f.owner.call(base)).json()).not.toEqual(expect.arrayContaining([expect.objectContaining({ definition: expect.anything() })]));

    // Validation and concurrency.
    expect((await f.owner.call(base, f.json({ name: "" }))).status).toBe(400);
    expect((await f.owner.call(base, f.json({ name: "SQL", definition: { range: { period: "7d" }, widgets: [{ id: "q", kind: "sql", w: 12, h: "l", query: "select 1" }] } }))).status).toBe(400);
    expect((await f.owner.call(base, f.json({ name: "Elsewhere", definition: { widgets: [metric("a", "another-teams-site")] } }))).status).toBe(400);
    expect((await f.owner.call(`/api/boards/${board.id}`, f.json({ name: "No version" }, "PUT"))).status).toBe(400);
    const renamed = await f.owner.call(`/api/boards/${board.id}`, f.json({ version: 1, name: "Growth 2" }, "PUT"));
    expect(await renamed.json()).toMatchObject({ name: "Growth 2", version: 2, definition });
    const stale = await f.owner.call(`/api/boards/${board.id}`, f.json({ version: 1, name: "Stale" }, "PUT"));
    expect([stale.status, await stale.json()]).toEqual([409, { error: "This board changed. Reload before saving." }]);
    expect((await f.owner.call("/api/boards/missing")).status).toBe(404);
    expect((await f.owner.call(`/api/boards/${board.id}/widgets`)).status).toBe(404);

    // A guest granted one site reads the team board, but only that site is named or readable.
    const guest = await f.account("Guest");
    expect((await guest.call(base)).status).toBe(404);
    expect((await guest.call(`/api/boards/${board.id}`)).status).toBe(404);
    saveSiteMember(f.db, f.owner.id, f.first.id, { email: "guest@example.test", role: "viewer" });
    const seen = await (await guest.call(`/api/boards/${board.id}`)).json() as Board;
    expect(seen).toMatchObject({ name: "Growth 2", canEdit: false, unavailableSites: { [f.second.id]: "no_access" } });
    expect(seen.sites.map((site) => site.domain)).toEqual(["one.test"]);
    expect(JSON.stringify(seen)).not.toContain("two.test");
    const report = (siteId: string) => guest.call(`/api/sites/${siteId}/reports/metrics`, f.json({ start: 0, end: 86400000 }));
    expect([(await report(f.first.id)).status, (await report(f.second.id)).status]).toEqual([200, 404]);
    expect((await guest.call(`/api/boards/${board.id}`, f.json({ version: 2, name: "Hijack" }, "PUT"))).status).toBe(403);
    expect((await guest.call(`/api/boards/${board.id}`, { method: "DELETE", headers: { origin: "http://localhost:8787" } })).status).toBe(403);
    expect((await guest.call(base, f.json({ name: "Shared", visibility: "team" }))).status).toBe(403);
    expect((await guest.call(`/api/boards/${board.id}/duplicate`, f.json({ visibility: "team" }))).status).toBe(403);
    // Their copy is personal and keeps only the widgets they can read.
    const copy = await (await guest.call(`/api/boards/${board.id}/duplicate`, f.json({ name: "Mine" }))).json() as Board;
    expect(copy).toMatchObject({ name: "Mine", visibility: "personal", canEdit: true, unavailableSites: {} });
    expect(copy.definition.widgets.map((widget) => widget.id)).toEqual(["a", "n"]);
    expect((await guest.call(base, f.json({ name: "Peek", definition: { widgets: [metric("b", f.second.id)] } }))).status).toBe(400);
    expect((await (await guest.call(base)).json() as BoardSummary[]).map((b) => [b.name, b.visibility, b.canEdit])).toEqual([["Growth 2", "team", false], ["Mine", "personal", true]]);
    // The owner sees neither the guest's personal board nor a way into it.
    expect((await (await f.owner.call(base)).json() as BoardSummary[]).map((b) => b.name)).toEqual(["Growth 2"]);
    expect((await f.owner.call(`/api/boards/${copy.id}`)).status).toBe(404);
    expect((await f.owner.call(`/api/boards/${copy.id}`, { method: "DELETE", headers: { origin: "http://localhost:8787" } })).status).toBe(404);

    // Someone outside the team cannot tell whether a board exists.
    const outsider = await f.account("Outsider");
    expect((await outsider.call(base)).status).toBe(404);
    expect([(await outsider.call(`/api/boards/${board.id}`)).status, (await outsider.call("/api/boards/missing")).status]).toEqual([404, 404]);
    expect((await outsider.call(`/api/boards/${board.id}/duplicate`, f.json({}))).status).toBe(404);

    // A team that requires two-factor authentication refuses a member who has not enrolled.
    f.db.sqlite.query("UPDATE user SET two_factor_enabled=1 WHERE id=?").run(f.owner.id);
    f.db.sqlite.query("UPDATE teams SET require_two_factor=1 WHERE id=?").run(f.team.id);
    const locked = await guest.call(`/api/boards/${board.id}`);
    expect([locked.status, (await locked.json()).code]).toEqual([403, "two_factor_required"]);
    expect((await guest.call(base)).status).toBe(403);
    f.db.sqlite.query("UPDATE teams SET require_two_factor=0 WHERE id=?").run(f.team.id);

    // Boards never query analytics: only the two widget reports above reached it.
    expect(f.queries).toEqual(["/overview-totals"]);
    const removed = await f.owner.call(`/api/boards/${board.id}`, { method: "DELETE", headers: { origin: "http://localhost:8787" } });
    expect([removed.status, await removed.json()]).toEqual([200, { deleted: true }]);
    expect((await guest.call(`/api/boards/${board.id}`)).status).toBe(404);
  } finally {
    await f.close();
  }
});
