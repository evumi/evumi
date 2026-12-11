import { test, expect } from "bun:test";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ControlDatabase } from "@evumi/db";
import { loadImportSource } from "@evumi/imports";
import type { ImportJob, ImportQueue } from "@evumi/queue";
import { ImportService } from "./imports";
const filename = "imported_visitors_20240101_20240101.csv",
  content = "date,visitors,pageviews\n2024-01-01,10,20\n";
test('GA4 aggregate precedence is an explicit administrator-only migration action', async () => {
  const s = setup();
  try {
    const run = s.service.create('owner', s.site.id, { filename, bytes: content.length });
    const policy = { nativePolicy: 'preserve-sequences' as const };
    const calls: unknown[] = [], analytics = async (path: string, body: unknown) => { calls.push({ path, body }); return {}; };
    await expect(s.service.action('owner', s.site.id, run.id, 'publish', analytics, policy)).rejects.toThrow('completed GA4');
    s.db.sqlite.query("UPDATE import_runs SET source='ga4',state='queued' WHERE id=?").run(run.id);
    await expect(s.service.action('viewer', s.site.id, run.id, 'preview', analytics, policy)).rejects.toThrow('administrator');
    await expect(s.service.action('other', s.site.id, run.id, 'publish', analytics, policy)).rejects.toThrow();
    await expect(s.service.action('owner', 'wrong-site', run.id, 'publish', analytics, policy)).rejects.toThrow();
    expect(calls).toHaveLength(0);
    await s.service.action('owner', s.site.id, run.id, 'publish', analytics, policy);
    expect(calls).toEqual([{ path: '/imports/publish', body: { teamId: s.team.id, siteId: s.site.id, id: run.id, ...policy } }]);
  } finally { await s.close(); }
});
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "evumi-spool-")),
    db = new ControlDatabase(":memory:");
  for (const id of ["owner", "viewer", "other"])
    db.sqlite
      .query(
        "INSERT INTO user(id,name,email,created_at,updated_at) VALUES (?,?,?,?,?)",
      )
      .run(id, id, id + "@example.test", 1, 1);
  const team = db.createTeam("owner", "Example"),
    site = db.createSite("owner", team.id, "example.com", "UTC");
  db.sqlite
    .query("INSERT INTO memberships(team_id,user_id,role) VALUES (?,?,?)")
    .run(team.id, "viewer", "viewer");
  const jobs = new Map<string, ImportJob>(),
    fake = {
      available: false,
      async add(job: ImportJob) {
        if (!this.available) throw new Error("Redis unavailable");
        jobs.set(job.id, job);
      },
      async remove(id: string) {
        jobs.delete(id);
      },
      async state() {
        return { state: "waiting", error: null };
      },
      async close() {},
    };
  const service = new ImportService(db, fake as unknown as ImportQueue, dir);
  return {
    dir,
    db,
    site,
    team,
    jobs,
    fake,
    service,
    close: async () => {
      await service.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
test("upload uses a durable SQLite outbox across Redis failure and validates spool ownership/checksum", async () => {
  const s = setup();
  try {
    const created = s.service.create("owner", s.site.id, {
      filename,
      bytes: Buffer.byteLength(content),
      timezone: "UTC",
    });
    await s.service.upload(
      "owner",
      s.site.id,
      created.id,
      new Request("http://localhost/upload", { method: "PUT", body: content }),
    );
    await s.service.dispatch();
    expect(s.jobs.size).toBe(0);
    expect(s.db.sqlite.query("SELECT dispatched_at FROM outbox").get()).toEqual(
      { dispatched_at: null },
    );
    s.fake.available = true;
    await s.service.dispatch();
    await s.service.dispatch();
    expect(s.jobs.size).toBe(1);
    const job = s.jobs.get(created.id)!;
    expect(Object.keys(job).sort()).toEqual([
      "id",
      "manifestSha256",
      "siteId",
      "teamId",
    ]);
    const loaded = await loadImportSource(s.dir, job);
    expect(loaded.spec.siteId).toBe(s.site.id);
    expect(readFileSync(loaded.sources[0]!.path, "utf8")).toBe(content);
    await expect(
      loadImportSource(s.dir, { ...job, siteId: "other" }),
    ).rejects.toThrow("ownership");
    await expect(
      loadImportSource(s.dir, { ...job, id: "../escape" }),
    ).rejects.toThrow("ID");
    writeFileSync(loaded.sources[0]!.path, content.replace("10", "11"));
    await expect(loadImportSource(s.dir, job)).rejects.toThrow("checksum");
  } finally {
    await s.close();
  }
});
test("import endpoints enforce administrator rights, reserve quotas and recover interrupted uploads without partial queue jobs", async () => {
  const s = setup();
  try {
    const body = {
      filename,
      bytes: Buffer.byteLength(content),
      timezone: "UTC",
    };
    expect(() => s.service.create("viewer", s.site.id, body)).toThrow(
      "administrator",
    );
    expect(() => s.service.create("other", s.site.id, body)).toThrow();
    expect(() =>
      s.service.create("owner", s.site.id, {
        ...body,
        filename: "../export.zip",
      }),
    ).toThrow("filename");
    expect(() =>
      s.service.create("owner", s.site.id, {
        ...body,
        bytes: 600 * 1024 * 1024,
      }),
    ).toThrow("512 MiB");
    const run = s.service.create("owner", s.site.id, body);
    await expect(
      s.service.upload(
        "owner",
        s.site.id,
        run.id,
        new Request("http://localhost", { method: "PUT", body: "partial" }),
      ),
    ).rejects.toThrow("Incomplete");
    expect(s.db.sqlite.query("SELECT count(*) n FROM outbox").get()).toEqual({
      n: 0,
    });
    await expect(
      s.service.upload(
        "viewer",
        s.site.id,
        run.id,
        new Request("http://localhost", { method: "PUT", body: content }),
      ),
    ).rejects.toThrow("administrator");
    await s.service.upload(
      "owner",
      s.site.id,
      run.id,
      new Request("http://localhost", { method: "PUT", body: content }),
    );
    expect(
      await s.service.upload(
        "owner",
        s.site.id,
        run.id,
        new Request("http://localhost", {
          method: "PUT",
          body: "changed source must not overwrite",
        }),
      ),
    ).toMatchObject({ alreadyAccepted: true });
    expect(readFileSync(join(s.dir, run.id, "source.bin"), "utf8")).toBe(
      content,
    );
    for (let i = 0; i < 9; i++) s.service.create("owner", s.site.id, body);
    expect(() => s.service.create("owner", s.site.id, body)).toThrow(
      "storage limit",
    );
    await expect(
      s.service.action("viewer", s.site.id, run.id, "revoke", async () => ({})),
    ).rejects.toThrow("administrator");
    await s.service.action(
      "owner",
      s.site.id,
      run.id,
      "revoke",
      async () => ({}),
    );
    expect(s.db.sqlite.query("SELECT count(*) n FROM outbox").get()).toEqual({
      n: 0,
    });
    expect(s.service.create("owner", s.site.id, body).state).toBe("uploading");
  } finally {
    await s.close();
  }
});
test("an Umami upload keeps its own filename rules, seals the range and site domains into the manifest and stays administrator-only", async () => {
  const s = setup();
  try {
    const events = "session_id,created_at,event_type,url_path\nabc,2024-03-01 10:00:00,1,/\n",
      body = { source: "umami", filename: "umami-export.csv.gz", bytes: Buffer.byteLength(events), timezone: "Europe/Berlin" };
    expect(() => s.service.create("viewer", s.site.id, body)).toThrow("administrator");
    expect(() => s.service.create("owner", s.site.id, { ...body, source: "matomo" })).toThrow("Unsupported import source");
    expect(() => s.service.create("owner", s.site.id, { ...body, filename: "export.json" })).toThrow(".csv or .csv.gz");
    // The Plausible naming rule still applies to its own source.
    expect(() => s.service.create("owner", s.site.id, { ...body, source: "plausible-csv" })).toThrow("imported_TABLE");
    const run = s.service.create("owner", s.site.id, body);
    expect(s.db.sqlite.query("SELECT source FROM import_runs WHERE id=?").get(run.id)).toEqual({ source: "umami" });
    const put = (query: string, user = "owner") =>
      s.service.upload(user, s.site.id, run.id, new Request(`http://localhost/upload${query}`, { method: "PUT", body: events }));
    await expect(put("", "viewer")).rejects.toThrow("administrator");
    await expect(put("?endDate=2024-13-01")).rejects.toThrow("Invalid import date");
    await expect(put("?startDate=2024-03-02&endDate=2024-03-01")).rejects.toThrow("Invalid import date range");
    expect(s.db.sqlite.query("SELECT state FROM import_runs WHERE id=?").get(run.id)).toEqual({ state: "uploading" });
    s.db.sqlite.query("INSERT INTO site_domains VALUES (?,?)").run("blog.example.com", s.site.id);
    expect(await put("?startDate=2024-01-01&endDate=2024-03-31")).toMatchObject({ state: "queued" });
    s.fake.available = true;
    await s.service.dispatch();
    const job = s.jobs.get(run.id)!, loaded = await loadImportSource(s.dir, job);
    expect(loaded.spec).toMatchObject({ source: "umami", timezone: "Europe/Berlin", siteId: s.site.id, teamId: s.team.id });
    expect(loaded.umami).toEqual({ startDate: "2024-01-01", endDate: "2024-03-31", hostnames: ["example.com", "blog.example.com"] });
    expect(loaded.sources).toEqual([{ path: join(s.dir, run.id, "source.bin"), filename: "umami-export.csv.gz" }]);
    // The range is part of the checksummed manifest: editing it afterwards is refused.
    const manifestPath = join(s.dir, run.id, "manifest.json");
    writeFileSync(manifestPath, readFileSync(manifestPath, "utf8").replace("2024-03-31", "2024-04-30"));
    await expect(loadImportSource(s.dir, job)).rejects.toThrow("manifest checksum");
    const listed = await s.service.list("owner", s.site.id, async () => []);
    expect(listed.map((r) => r.source)).toEqual(["umami"]);
    // A Plausible upload is unchanged and carries no Umami options.
    const csv = s.service.create("owner", s.site.id, { filename, bytes: Buffer.byteLength(content) });
    await s.service.upload("owner", s.site.id, csv.id, new Request("http://localhost/upload?endDate=2024-03-31", { method: "PUT", body: content }));
    await s.service.dispatch();
    const plain = await loadImportSource(s.dir, s.jobs.get(csv.id)!);
    expect(plain.spec.source).toBe("plausible-csv");
    expect(plain.umami).toBeUndefined();
  } finally {
    await s.close();
  }
});
