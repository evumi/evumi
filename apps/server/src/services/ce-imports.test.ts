import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, appendFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  ControlDatabase,
  saveGoal,
  savePreferences,
  sitePreferences,
  updateGeneral,
  excludes,
} from "@evumi/db";
import { AnalyticsStore } from "@evumi/analytics";
import type { ImportQueue, ImportJob } from "@evumi/queue";
import { loadCeImportSource, sha, ceUploadChunkBytes } from "@evumi/imports/ce";
import { exportCePackage } from "../../../../packages/imports/src/ce-package";
import { targetCeFixture } from "../../../../tests/fixtures/ce-snapshot";
import { CeImportService } from "./ce-imports";
import { HttpError } from "@evumi/shared";
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0)) await fn();
});
const request = (data: string | Buffer) =>
  new Request("http://localhost/upload", {
    method: "PUT",
    body: typeof data === "string" ? data : new Uint8Array(data),
  });
async function setup(
  configure?: (f: ReturnType<typeof targetCeFixture>) => void,
) {
  const root = await mkdtemp(join(tmpdir(), "evumi-ce-upload-")),
    db = new ControlDatabase(join(root, "control.db"));
  const store = await AnalyticsStore.open(join(root, "analytics"));
  cleanup.push(async () => {
    await store.close();
    db.close();
    await rm(root, { recursive: true, force: true });
  });
  for (const id of ["owner", "viewer", "other"])
    db.sqlite
      .query(
        "INSERT INTO user(id,name,email,created_at,updated_at) VALUES (?,?,?,?,?)",
      )
      .run(id, id, id + "@example.test", 1, 1);
  const team = db.createTeam("owner", "Fixture"),
    site = db.createSite("owner", team.id, "fixture.test", "UTC");
  db.sqlite
    .query("INSERT INTO memberships(team_id,user_id,role) VALUES (?,?,?)")
    .run(team.id, "viewer", "viewer");
  const jobs = new Map<string, ImportJob>(),
    queue = {
      available: false,
      active: false,
      async add(j: ImportJob) {
        if (!this.available) throw new Error("offline");
        jobs.set(j.id, j);
      },
      async remove(id: string) {
        if (this.active) throw new HttpError(409, "active");
        jobs.delete(id);
      },
      async state() {
        return { state: this.active ? "active" : "waiting", error: null };
      },
      async close() {},
    };
  const dir = join(root, "spool"),
    service = new CeImportService(db, queue as unknown as ImportQueue, dir);
  const sourceDir = join(root, "source"),
    fixture = targetCeFixture();
  configure?.(fixture);
  const manifest = await exportCePackage({
    source: fixture.source,
    directory: sourceDir,
    snapshotId: "upload-fixture",
    siteIds: ["1"],
    version: "v3.2.1",
    frozenSnapshot: true,
  });
  const text = await readFile(join(sourceDir, "manifest.json"), "utf8");
  const input = {
    manifestText: text,
    manifestChecksum: sha(text),
    sourceSiteId: "1",
    timezone: "UTC",
    start: Date.UTC(2024, 0, 1),
    end: Date.UTC(2024, 0, 3),
  };
  const analytics = (path: string, p: any) =>
    path.endsWith("/configuration")
      ? store.ceConfiguration(p.teamId, p.siteId, p.id)
      : path.endsWith("/list")
        ? store.listCeImports(p.teamId, p.siteId)
        : path.endsWith("/preview")
          ? store.previewCeImport(p.teamId, p.siteId, p.id)
          : path.endsWith("/publish")
            ? store.publishCeImport(p.teamId, p.siteId, p.id)
            : store.revokeCeImport(p.teamId, p.siteId, p.id);
  const uploadAll = async (id: string) => {
    for (const f of [manifest.config, ...manifest.files])
      await service.upload(
        "owner",
        site.id,
        id,
        f.filename,
        0,
        request(await readFile(join(sourceDir, f.filename))),
      );
  };
  return {
    root,
    dir,
    db,
    store,
    site,
    team,
    jobs,
    queue,
    service,
    sourceDir,
    manifest,
    input,
    analytics,
    uploadAll,
  };
}

test("CE directory upload survives Redis outage, rejects partial packages, queues IDs only, previews/publishes/revokes through owner storage", async () => {
  const s = await setup(),
    run = await s.service.create("owner", s.site.id, s.input);
  await expect(
    s.service.complete("owner", s.site.id, run.id),
  ).rejects.toMatchObject({ status: 409 });
  await s.uploadAll(run.id);
  await s.service.complete("owner", s.site.id, run.id);
  await s.service.dispatch();
  expect(s.jobs.size).toBe(0);
  expect(s.db.sqlite.query("SELECT dispatched_at FROM outbox").get()).toEqual({
    dispatched_at: null,
  });
  expect(await s.service.complete("owner", s.site.id, run.id)).toMatchObject({
    alreadyAccepted: true,
  });
  const restarted = new CeImportService(
    s.db,
    s.queue as unknown as ImportQueue,
    s.dir,
  );
  s.queue.available = true;
  await restarted.dispatch();
  await restarted.dispatch();
  const job = s.jobs.get(run.id)!;
  expect(Object.keys(job).sort()).toEqual([
    "id",
    "kind",
    "manifestSha256",
    "siteId",
    "teamId",
  ]);
  const source = await loadCeImportSource(s.dir, job);
  await expect(
    loadCeImportSource(s.dir, { ...job, teamId: "other" }),
  ).rejects.toThrow("ownership");
  await s.store.stageCeImport(source.spec, source.directory);
  const status = (await s.service.list("viewer", s.site.id, s.analytics))[0]!;
  expect(status).toMatchObject({
    state: "ready",
    summary: { events: "6", sessions: "2" },
  });
  expect(JSON.stringify(status)).not.toContain("config.json");
  expect(
    (
      await s.service.action(
        "viewer",
        s.site.id,
        run.id,
        "preview",
        s.analytics,
      )
    ).canPublish,
  ).toBe(true);
  await expect(
    s.service.action("viewer", s.site.id, run.id, "publish", s.analytics),
  ).rejects.toMatchObject({ status: 403 });
  await s.service.action("owner", s.site.id, run.id, "publish", s.analytics);
  const query = {
    teamId: s.team.id,
    siteId: s.site.id,
    timezone: "UTC",
    start: Date.UTC(2023, 11, 31),
    end: s.input.end,
  };
  expect((await s.store.overview(query)).pageviews).toBe(15);
  await s.service.action("owner", s.site.id, run.id, "revoke", s.analytics);
  expect((await s.store.overview(query)).pageviews).toBe(0);
  expect(
    (await s.service.list("owner", s.site.id, s.analytics))[0]!.state,
  ).toBe("revoked");
  expect(s.jobs.size).toBe(0);
});

test("CE resume preserves committed prefixes, truncates interrupted tails and never accepts changed files or paths", async () => {
  const s = await setup(),
    run = await s.service.create("owner", s.site.id, s.input),
    file = s.manifest.config;
  const original = await readFile(join(s.sourceDir, file.filename));
  await expect(
    s.service.upload(
      "owner",
      s.site.id,
      run.id,
      "../escape",
      0,
      request(original),
    ),
  ).rejects.toMatchObject({ status: 422 });
  await expect(
    s.service.upload(
      "owner",
      s.site.id,
      run.id,
      file.filename,
      1,
      request(original),
    ),
  ).rejects.toMatchObject({ status: 409 });
  await expect(
    s.service.upload(
      "owner",
      s.site.id,
      run.id,
      file.filename,
      0,
      request(original.subarray(0, 5)),
    ),
  ).rejects.toThrow("Incomplete");
  expect((await s.service.create("owner", s.site.id, s.input)).id).toBe(run.id);
  expect(
    await s.service.upload(
      "owner",
      s.site.id,
      run.id,
      file.filename,
      0,
      request(original),
    ),
  ).toEqual({ received: original.length, verified: true });
  expect(
    await s.service.upload(
      "owner",
      s.site.id,
      run.id,
      file.filename,
      0,
      request("lost-response retry"),
    ),
  ).toEqual({ received: original.length, verified: true });
  expect(await readFile(join(s.dir, run.id, "package", file.filename))).toEqual(
    original,
  );
  const f = s.manifest.files[0]!,
    data = await readFile(join(s.sourceDir, f.filename));
  await expect(
    s.service.upload(
      "owner",
      s.site.id,
      run.id,
      f.filename,
      0,
      request(Buffer.alloc(data.length, 32)),
    ),
  ).rejects.toThrow("checksum");
  expect(
    (await s.service.create("owner", s.site.id, s.input)).files.find(
      (x) => x.filename === f.filename,
    )?.received,
  ).toBe(0);
  await s.service.upload(
    "owner",
    s.site.id,
    run.id,
    f.filename,
    0,
    request(data),
  );
  await expect(
    s.service.upload("other", s.site.id, run.id, f.filename, 0, request(data)),
  ).rejects.toMatchObject({ status: 404 });
});

test("CE chunk checkpoint resumes across service restart, including uncommitted bytes after the last durable offset", async () => {
  const s = await setup();
  const m = JSON.parse(s.input.manifestText),
    data = Buffer.alloc(ceUploadChunkBytes + 1024, 97),
    f = m.files[0];
  f.bytes = data.length;
  f.sha256 = sha(data.toString());
  const text = JSON.stringify(m),
    input = { ...s.input, manifestText: text, manifestChecksum: sha(text) };
  const run = await s.service.create("owner", s.site.id, input);
  expect(
    await s.service.upload(
      "owner",
      s.site.id,
      run.id,
      f.filename,
      0,
      request(data.subarray(0, ceUploadChunkBytes)),
    ),
  ).toEqual({ received: ceUploadChunkBytes, verified: false });
  await appendFile(
    join(s.dir, run.id, "package", f.filename),
    Buffer.alloc(500, 98),
  );
  const resumed = new CeImportService(
    s.db,
    s.queue as unknown as ImportQueue,
    s.dir,
  );
  expect(
    (await resumed.create("owner", s.site.id, input)).files.find(
      (x) => x.filename === f.filename,
    )?.received,
  ).toBe(ceUploadChunkBytes);
  expect(
    await resumed.upload(
      "owner",
      s.site.id,
      run.id,
      f.filename,
      ceUploadChunkBytes,
      request(data.subarray(ceUploadChunkBytes)),
    ),
  ).toEqual({ received: data.length, verified: true });
  expect(await readFile(join(s.dir, run.id, "package", f.filename))).toEqual(
    data,
  );
});

test("CE cancellation fences pending dispatch, survives active worker and analytics outage, then releases reserved quota only after removal", async () => {
  const s = await setup(),
    run = await s.service.create("owner", s.site.id, s.input);
  await s.uploadAll(run.id);
  await s.service.complete("owner", s.site.id, run.id);
  s.queue.available = true;
  await s.service.dispatch();
  s.queue.active = true;
  await expect(
    s.service.action("owner", s.site.id, run.id, "revoke", s.analytics),
  ).rejects.toMatchObject({ status: 409 });
  expect(s.db.sqlite.query("SELECT state FROM ce_import_runs").get()).toEqual({
    state: "revoking",
  });
  expect(s.db.sqlite.query("SELECT count(*) n FROM outbox").get()).toEqual({
    n: 0,
  });
  await s.service.dispatch();
  s.queue.active = false;
  await s.service.recover(async () => {
    throw new HttpError(503, "offline");
  });
  expect(s.db.sqlite.query("SELECT state FROM ce_import_runs").get()).toEqual({
    state: "revoking",
  });
  await s.service.recover(s.analytics);
  expect(s.db.sqlite.query("SELECT state FROM ce_import_runs").get()).toEqual({
    state: "revoked",
  });
  await expect(
    s.service.action("owner", s.site.id, run.id, "publish", s.analytics),
  ).rejects.toMatchObject({ status: 409 });
  expect((await s.service.create("owner", s.site.id, s.input)).id).not.toBe(
    run.id,
  );
});

test("CE public upload rejects non-admins, oversized quotas, foreign sites, invalid ranges and unexpected secret columns", async () => {
  const s = await setup();
  await expect(
    s.service.create("viewer", s.site.id, s.input),
  ).rejects.toMatchObject({ status: 403 });
  await expect(
    s.service.create("other", s.site.id, s.input),
  ).rejects.toMatchObject({ status: 404 });
  await expect(
    s.service.create("owner", s.site.id, { ...s.input, sourceSiteId: "99" }),
  ).rejects.toMatchObject({ status: 422 });
  await expect(
    s.service.create("owner", s.site.id, { ...s.input, end: s.input.start }),
  ).rejects.toMatchObject({ status: 422 });
  await expect(
    new CeImportService(
      s.db,
      s.queue as unknown as ImportQueue,
      s.dir,
      1,
    ).create("owner", s.site.id, s.input),
  ).rejects.toMatchObject({ status: 409 });
  const config = JSON.parse(
    await readFile(join(s.sourceDir, "config.json"), "utf8"),
  );
  config.tables.sites[0].password = "must not be accepted";
  const raw = JSON.stringify(config),
    m = JSON.parse(s.input.manifestText);
  m.config.bytes = Buffer.byteLength(raw);
  m.config.sha256 = sha(raw);
  s.manifest.config = m.config;
  await writeFile(join(s.sourceDir, "config.json"), raw);
  const manifestText = JSON.stringify(m),
    run = await s.service.create("owner", s.site.id, {
      ...s.input,
      manifestText,
      manifestChecksum: sha(manifestText),
    });
  await s.uploadAll(run.id);
  await expect(s.service.complete("owner", s.site.id, run.id)).rejects.toThrow(
    "configuration",
  );
  expect(s.db.sqlite.query("SELECT count(*) n FROM outbox").get()).toEqual({
    n: 0,
  });
});

function configurationFixture(f: ReturnType<typeof targetCeFixture>) {
  f.config.tables.goals = [
    {
      id: "1",
      site_id: "1",
      event_name: "Purchase",
      page_path: null,
      display_name: "购买",
      scroll_threshold: -1,
      custom_props: {},
    },
    {
      id: "2",
      site_id: "1",
      event_name: null,
      page_path: "/thank-you",
      display_name: "完成购买",
      scroll_threshold: -1,
      custom_props: {},
    },
    {
      id: "3",
      site_id: "1",
      event_name: "Purchase",
      page_path: null,
      display_name: "专业版购买",
      scroll_threshold: -1,
      custom_props: { plan: "pro" },
    },
    {
      id: "4",
      site_id: "1",
      event_name: null,
      page_path: "/",
      display_name: "阅读到底",
      scroll_threshold: 90,
      custom_props: {},
    },
    {
      id: "5",
      site_id: "1",
      event_name: null,
      page_path: "/docs/*",
      display_name: "阅读文档",
      scroll_threshold: -1,
      custom_props: {},
    },
  ];
  f.config.tables.tracker_script_configuration = [
    {
      id: "pa-123456789012345678901",
      site_id: "1",
      outbound_links: true,
      file_downloads: true,
      tagged_events: false,
      pageview_props: false,
      hash_based_routing: false,
      revenue_tracking: false,
      track_404_pages: false,
      form_submissions: false,
    },
  ];
  f.config.tables.shield_rules_ip = [
    {
      id: "00000000-0000-4000-8000-000000000001",
      site_id: "1",
      inet: "192.0.2.0/24",
      action: "deny",
    },
  ];
  f.config.tables.shield_rules_page = [
    {
      id: "00000000-0000-4000-8000-000000000002",
      site_id: "1",
      page_path: "/internal/**",
      action: "deny",
    },
  ];
  f.config.tables.shield_rules_hostname = [
    {
      id: "00000000-0000-4000-8000-000000000003",
      site_id: "1",
      hostname: "*.example.test",
      action: "allow",
    },
  ];
  f.config.tables.team_memberships = [
    { id: "1", team_id: "7", user_id: "7", role: "owner" },
  ];
  f.config.tables.users = [{ id: "7", email: "private@source.test" }];
  f.config.tables.sites![0]!.allowed_event_props = ["plan"];
}
async function stagedConfiguration(configure = configurationFixture) {
  const s = await setup(configure),
    run = await s.service.create("owner", s.site.id, s.input);
  await s.uploadAll(run.id);
  await s.service.complete("owner", s.site.id, run.id);
  s.queue.available = true;
  await s.service.dispatch();
  const source = await loadCeImportSource(s.dir, s.jobs.get(run.id)!);
  await s.store.stageCeImport(source.spec, source.directory);
  const call = (
    action: "preview" | "apply" | "rollback",
    body: unknown = undefined,
    actor = "owner",
  ) =>
    s.service.configuration(
      actor,
      s.site.id,
      run.id,
      action,
      body,
      s.analytics,
    );
  return { ...s, run, call };
}

test("CE configuration previews complete goal mappings, preserves conditions, applies selected items atomically and rolls back without touching unrelated settings", async () => {
  const s = await stagedConfiguration();
  updateGeneral(s.db, "owner", s.site.id, { timezone: "Asia/Shanghai" });
  savePreferences(s.db, "owner", s.site.id, {
    blockedIPs: ["198.51.100.2"],
    hiddenProperties: ["private"],
    trackerFeatures: ["tagged-events"],
  });
  const original = sitePreferences(s.db, s.site.id);
  await expect(s.call("preview", undefined, "viewer")).rejects.toMatchObject({
    status: 403,
  });
  const { preview: p } = await s.call("preview");
  expect(
    p!.items.filter((i) => i.state === "unsupported").map((i) => i.key),
  ).toEqual([]);
  expect(p!.notices.join(" ")).toContain("成员 1 项");
  expect(p!.notices.join(" ")).toContain("允许列表");
  expect(JSON.stringify(p)).not.toContain("private@source.test");
  const keys = p!.items
      .filter((i) => ["add", "update"].includes(i.state))
      .map((i) => i.key),
    request = { token: p!.token, keys };
  const a = (await s.call("apply", request)).application!;
  expect(a.changes.find((c) => c.key === "goal:3")?.after).toMatchObject({
    customProps: { plan: "pro" },
  });
  expect(a.changes.find((c) => c.key === "goal:4")?.after).toMatchObject({
    scrollThreshold: 90,
  });
  expect(a.changes.find((c) => c.key === "goal:5")?.after).toMatchObject({
    value: "/docs/*",
  });
  expect(a.state).toBe("applied");
  expect(a.canRollback).toBe(true);
  expect(a.changes.length).toBe(10);
  expect(s.db.site("owner", s.site.id).timezone).toBe("UTC");
  expect(sitePreferences(s.db, s.site.id)).toMatchObject({
    blockedIPs: ["198.51.100.2", "192.0.2.0/24"],
    trackerFeatures: ["file-downloads", "outbound-links"],
    hiddenProperties: ["private"],
  });
  expect(
    s.db.sqlite.query("SELECT name FROM goals ORDER BY name").all(),
  ).toHaveLength(5);
  expect(s.db.sqlite.query("SELECT count(*) n FROM memberships").get()).toEqual(
    { n: 2 },
  );
  expect((await s.call("apply", request)).application!.appliedAt).toBe(
    a.appliedAt,
  );
  const restarted = new CeImportService(
    s.db,
    s.queue as unknown as ImportQueue,
    s.dir,
  );
  expect(
    (
      await restarted.configuration(
        "owner",
        s.site.id,
        s.run.id,
        "preview",
        undefined,
        s.analytics,
      )
    ).application!.changes,
  ).toEqual(a.changes);
  // Removing raw data leaves independently applied settings available for explicit rollback.
  await s.service.action("owner", s.site.id, s.run.id, "revoke", s.analytics);
  expect((await s.call("preview")).application!.state).toBe("applied");
  savePreferences(s.db, "owner", s.site.id, {
    hiddenProperties: ["new-secret"],
  });
  expect((await s.call("rollback")).application!.state).toBe("rolled-back");
  expect(sitePreferences(s.db, s.site.id)).toEqual({
    ...original,
    hiddenProperties: ["new-secret"],
  });
  expect(s.db.site("owner", s.site.id).timezone).toBe("Asia/Shanghai");
  expect(s.db.sqlite.query("SELECT count(*) n FROM goals").get()).toEqual({
    n: 0,
  });
  expect((await s.call("rollback")).application!.state).toBe("rolled-back");
});

test("CE hostname migration preserves mixed-rule semantics, replaces the allowlist and detects rollback conflicts", async () => {
  const s = await stagedConfiguration(f => {
    configurationFixture(f);
    f.config.tables.shield_rules_hostname = [
      {id: "00000000-0000-4000-8000-000000000001", site_id: "1", hostname: "app**.example.test", action: "allow"},
      {id: "00000000-0000-4000-8000-000000000002", site_id: "1", hostname: "app-denied.example.test", action: "deny"},
      {id: "00000000-0000-4000-8000-000000000003", site_id: "1", hostname: "example.test", action: "allow"},
    ];
  });
  savePreferences(s.db, "owner", s.site.id, {allowedHostnames: ["old.test"], blockedHostnames: ["app-blocked.example.test"], allowAllDomains: false, allowedDomains: ["example.test"]});
  const p = (await s.call("preview")).preview!;
  expect(p.items.find(item => item.key === "allowedHostnames")).toMatchObject({before: ["old.test"], after: ["app**.example.test", "example.test"], state: "update"});
  await s.call("apply", {token: p.token, keys: ["allowedHostnames"]});
  const prefs = sitePreferences(s.db, s.site.id);
  const blocked = (host: string) => excludes(prefs, {hostname: host, pathname: "/"}, "127.0.0.1");
  expect(blocked("old.test")).toBe(true);
  expect(blocked("app-prod.example.test")).toBe(false);
  expect(blocked("app-denied.example.test")).toBe(false); // CE ignores deny entries in the allowlist.
  expect(blocked("example.test")).toBe(false);
  expect(blocked("app-blocked.example.test")).toBe(true); // Existing local exclusions still apply.
  expect(prefs.allowAllDomains).toBe(false);
  expect(prefs.allowedDomains).toEqual(["example.test"]);
  savePreferences(s.db, "owner", s.site.id, {allowedHostnames: ["new.test"]});
  await expect(s.call("rollback")).rejects.toMatchObject({status: 409});
  expect(sitePreferences(s.db, s.site.id).allowedHostnames).toEqual(["new.test"]);
  savePreferences(s.db, "owner", s.site.id, {allowedHostnames: prefs.allowedHostnames});
  await s.call("rollback");
  expect(sitePreferences(s.db, s.site.id).allowedHostnames).toEqual(["old.test"]);
});

test("CE deny-only hostname rules reject every host and rollback restores the disabled allowlist", async () => {
  const s = await stagedConfiguration(f => {
    configurationFixture(f);
    f.config.tables.shield_rules_hostname![0]!.action = "deny";
  });
  const p = (await s.call("preview")).preview!;
  expect(p.items.find(item => item.key === "allowedHostnames")).toMatchObject({before: null, after: []});
  await s.call("apply", {token: p.token, keys: ["allowedHostnames"]});
  expect(excludes(sitePreferences(s.db, s.site.id), {hostname: "anything.test", pathname: "/"}, "127.0.0.1")).toBe(true);
  expect(sitePreferences(s.db, s.site.id).blockedHostnames).toEqual([]);
  await s.call("rollback");
  expect(sitePreferences(s.db, s.site.id).allowedHostnames).toBeNull();
});

test("invalid CE hostname groups are not partially applied and a changed policy invalidates preview", async () => {
  const s = await stagedConfiguration(f => {
    configurationFixture(f);
    f.config.tables.shield_rules_hostname!.push({id: "00000000-0000-4000-8000-000000000002", site_id: "1", hostname: "bad.test", action: "unknown"});
  });
  const p = (await s.call("preview")).preview!;
  expect(p.items.find(item => item.key === "allowedHostnames")?.state).toBe("unsupported");
  await expect(s.call("apply", {token: p.token, keys: ["goal:1", "allowedHostnames"]})).rejects.toMatchObject({status: 409});
  expect(sitePreferences(s.db, s.site.id).allowedHostnames).toBeNull();
  expect(s.db.sqlite.query("SELECT count(*) n FROM goals").get()).toEqual({n: 0});
  savePreferences(s.db, "owner", s.site.id, {allowedHostnames: ["manual.test"]});
  await expect(s.call("apply", {token: p.token, keys: ["goal:1"]})).rejects.toMatchObject({status: 409});
});

test("CE configuration detects stale previews, local rule/name conflicts and cannot overwrite subsequent edits on rollback", async () => {
  const s = await stagedConfiguration();
  saveGoal(s.db, "owner", s.site.id, {
    name: "Existing purchase",
    kind: "event",
    value: "Purchase",
  });
  const p = (await s.call("preview")).preview!;
  expect(p.items.find((i) => i.key === "goal:1")?.state).toBe("conflict");
  await expect(
    s.call("apply", { token: p.token, keys: ["goal:1"] }),
  ).rejects.toMatchObject({ status: 409 });
  savePreferences(s.db, "owner", s.site.id, { hiddenProperties: ["changed"] });
  await expect(
    s.call("apply", { token: p.token, keys: ["goal:2"] }),
  ).rejects.toMatchObject({ status: 409 });
  const next = (await s.call("preview")).preview!;
  const applied = (
    await s.call("apply", { token: next.token, keys: ["goal:2", "blockedIPs"] })
  ).application!;
  const goal = applied.changes.find((c) => c.type === "goal")!;
  saveGoal(
    s.db,
    "owner",
    s.site.id,
    { ...(goal.after as object), name: "Edited after import" },
    goal.targetId,
  );
  expect((await s.call("preview")).application!.conflicts).toEqual([
    "完成购买",
  ]);
  await expect(s.call("rollback")).rejects.toMatchObject({ status: 409 });
  expect(sitePreferences(s.db, s.site.id).blockedIPs).toEqual(["192.0.2.0/24"]);
  expect(
    s.db.sqlite.query("SELECT name FROM goals WHERE id=?").get(goal.targetId!),
  ).toEqual({ name: "Edited after import" });
});

test("CE configuration audit failure rolls back every preceding write; request cannot choose unknown actions or forge a token", async () => {
  const s = await stagedConfiguration(),
    p = (await s.call("preview")).preview!;
  await expect(
    s.call("apply", { token: "forged", keys: ["goal:1"] }),
  ).rejects.toMatchObject({ status: 409 });
  await expect(
    s.call("apply", { token: p.token, keys: ["__proto__"] }),
  ).rejects.toMatchObject({ status: 409 });
  s.db.sqlite.exec(
    "CREATE TRIGGER fail_config_audit BEFORE INSERT ON ce_config_applications BEGIN SELECT RAISE(ABORT, 'fixture disk-write failure'); END;",
  );
  await expect(
    s.call("apply", {
      token: p.token,
      keys: ["goal:1", "blockedPages", "trackerFeatures"],
    }),
  ).rejects.toThrow("fixture disk-write failure");
  expect(s.db.sqlite.query("SELECT count(*) n FROM goals").get()).toEqual({
    n: 0,
  });
  expect(sitePreferences(s.db, s.site.id).blockedPages).toEqual([]);
  expect(sitePreferences(s.db, s.site.id).trackerFeatures).toEqual([]);
  expect(
    s.db.sqlite.query("SELECT count(*) n FROM ce_config_applications").get(),
  ).toEqual({ n: 0 });
});

test("CE configuration rechecks admin after owner response and refuses partial or cross-site source data", async () => {
  const s = await stagedConfiguration();
  await expect(
    s.service.configuration(
      "other",
      s.site.id,
      s.run.id,
      "preview",
      undefined,
      s.analytics,
    ),
  ).rejects.toMatchObject({ status: 404 });
  await expect(
    s.service.configuration(
      "owner",
      s.site.id,
      s.run.id,
      "preview",
      undefined,
      async (path, p) => ({
        ...(await s.analytics(path, p)),
        sourceSiteId: "another",
      }),
    ),
  ).rejects.toMatchObject({ status: 409 });
  await expect(
    s.service.configuration(
      "owner",
      s.site.id,
      s.run.id,
      "preview",
      undefined,
      async (path, p) => {
        const r = await s.analytics(path, p);
        s.db.sqlite
          .query("UPDATE memberships SET role='viewer' WHERE user_id='owner'")
          .run();
        return r;
      },
    ),
  ).rejects.toMatchObject({ status: 403 });
});

test("CE configuration accepts 1000 goals with all available settings and can roll the complete selection back", async () => {
  const s = await stagedConfiguration((f) => {
    configurationFixture(f);
    f.config.tables.shield_rules_country = [{id: "00000000-0000-4000-8000-000000000004", site_id: "1", country_code: "DE", action: "deny"}];
    f.config.tables.goals = Array.from({ length: 1000 }, (_, i) => ({
      id: String(i + 1),
      site_id: "1",
      event_name: `Fixture event ${i}`,
      display_name: `Fixture goal ${i}`,
      custom_props: {},
      scroll_threshold: -1,
    }));
  });
  updateGeneral(s.db, "owner", s.site.id, { timezone: "Asia/Shanghai" });
  const preview = (await s.call("preview")).preview!;
  const keys = preview.items
    .filter((i) => ["add", "update"].includes(i.state))
    .map((i) => i.key);
  expect(keys).toHaveLength(1006);
  const applied = (await s.call("apply", { token: preview.token, keys }))
    .application!;
  expect(applied.changes).toHaveLength(1006);
  expect(s.db.sqlite.query("SELECT count(*) n FROM goals").get()).toEqual({
    n: 1000,
  });
  expect((await s.call("rollback")).application!.state).toBe("rolled-back");
  expect(s.db.sqlite.query("SELECT count(*) n FROM goals").get()).toEqual({
    n: 0,
  });
});

// Old application records have no optional rule fields. Reopening/upgrading must not create false conflicts.
test("legacy goal application stays rollbackable and condition edits are detected", async () => {
  const s = await stagedConfiguration();
  const p = (await s.call("preview")).preview!;
  const a = (
    await s.call("apply", { token: p.token, keys: ["goal:1", "goal:3"] })
  ).application!;
  expect(a.canRollback).toBe(true);
  const g = a.changes.find((c) => c.key === "goal:3")!;
  saveGoal(
    s.db,
    "owner",
    s.site.id,
    { ...(g.after as object), customProps: { plan: "business" } },
    g.targetId,
  );
  expect((await s.call("preview")).application!.conflicts).toEqual([
    "专业版购买",
  ]);
  await expect(s.call("rollback")).rejects.toMatchObject({ status: 409 });
  saveGoal(s.db, "owner", s.site.id, g.after, g.targetId);
  expect((await s.call("rollback")).application!.state).toBe("rolled-back");
});

test("applying a CE script configuration keeps options CE does not have, such as Web Vitals", async () => {
  const s = await stagedConfiguration();
  savePreferences(s.db, "owner", s.site.id, { trackerFeatures: ["tagged-events", "web-vitals"] });
  const { preview: p } = await s.call("preview");
  expect(p!.items.find((i) => i.key === "trackerFeatures")).toMatchObject({
    state: "update",
    after: ["file-downloads", "outbound-links", "web-vitals"],
  });
  await s.call("apply", { token: p!.token, keys: ["trackerFeatures"] });
  expect(sitePreferences(s.db, s.site.id).trackerFeatures).toEqual(["file-downloads", "outbound-links", "web-vitals"]);
});
