import { expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AnalyticsStore } from "./index";
import type { Receipt } from "@evumi/shared";

const extensionDirectory = process.env.EVUMI_OBJFS_EXTENSIONS;
test.skipIf(!extensionDirectory)(
  "signed object-storage extension persists separate team databases across eviction and restart",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "evumi-object-"));
    const options = {
      memoryLimit: "128MB",
      threads: 1,
      maxAttached: 1,
      extensionDirectory,
      storage: { backend: "object-local" as const },
    };
    let store: AnalyticsStore | undefined;
    const now = Date.now();
    const make = (teamId: string): Receipt => ({
      id: crypto.randomUUID(),
      teamId,
      siteId: "same-site-id",
      sequence: "1",
      receivedAt: now,
      visitorId: "visitor",
      previousVisitorId: "previous",
      name: "pageview",
      hostname: "example.test",
      pathname: "/",
      props: { plan: "free" },
      referrer: "",
      source: "",
      utmSource: "",
      utmMedium: "",
      utmCampaign: "",
      utmContent: "",
      utmTerm: "",
      browser: "Firefox",
      os: "Linux",
      device: "Desktop",
      country: "",
      scrollDepth: null,
      engagementTime: 0,
      interactive: true,
      revenue: null,
      trackerVersion: 1,
    });
    const a = make("team-a"),
      b = make("team-b"),
      batch = { id: "batch-a", teamId: a.teamId, events: [a] };
    const scope = (teamId: string) => ({
      teamId,
      siteId: "same-site-id",
      start: now - 1,
      end: now + 10000,
      timezone: "UTC",
    });
    try {
      store = await AnalyticsStore.open(dir, options);
      await store.ingest(batch);
      await store.ingest({
        id: "batch-b",
        teamId: b.teamId,
        events: [b, { ...b, id: crypto.randomUUID(), sequence: "2" }],
      });
      expect((await store.overview(scope("team-a"))).events).toBe(1);
      expect((await store.overview(scope("team-b"))).events).toBe(2);
      await store.close();
      store = undefined;
      expect(readdirSync(dir).filter((f) => f.startsWith("t_"))).toEqual([]);
      store = await AnalyticsStore.open(dir, options);
      expect(await store.ingest(batch)).toMatchObject({
        duplicate: true,
        written: 0,
      });
      expect((await store.overview(scope("team-a"))).events).toBe(1);
      expect((await store.overview(scope("team-b"))).events).toBe(2);
      await store.close();
      store = undefined;
      await expect(AnalyticsStore.open(dir)).rejects.toThrow(
        "storage target changed",
      );
    } finally {
      await store?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
  60000,
);

const fixture = join(import.meta.dir, "object-storage-crash.fixture.ts");
const fixtureNow = Date.now();
/** Starts a writer that commits `count` batches and keeps collecting its stdout lines. */
async function writer(dir: string, teamId: string, count: number, until: string, env: Record<string, string> = {}) {
  const child = Bun.spawn([process.execPath, fixture, dir, teamId, String(count)], {
    env: { ...process.env, EVUMI_OBJFS_EXTENSIONS: extensionDirectory, EVUMI_FIXTURE_NOW: String(fixtureNow), ...env },
    stdout: "pipe", stderr: "ignore",
  });
  const lines: string[] = [];
  void (async () => {
    let buffered = "";
    for await (const chunk of child.stdout) {
      buffered += new TextDecoder().decode(chunk);
      const split = buffered.split("\n");
      buffered = split.pop()!;
      lines.push(...split);
    }
  })();
  const waitFor = async (line: string) => {
    const deadline = Date.now() + 30_000;
    while (!lines.includes(line)) {
      if (Date.now() > deadline || child.exitCode !== null) { child.kill("SIGKILL"); throw new Error(`writer never printed ${line}: ${lines.join(" | ")}`); }
      await Bun.sleep(10);
    }
  };
  await waitFor(until);
  return { child, lines, waitFor };
}
const crashScope = (teamId: string) => ({ teamId, siteId: "crash-site", start: fixtureNow - 1, end: fixtureNow + 100_000, timezone: "UTC" });
const reopen = (dir: string) => AnalyticsStore.open(dir, { memoryLimit: "128MB", threads: 1, maxAttached: 1, extensionDirectory, storage: { backend: "object-local" } });

test.skipIf(!extensionDirectory)(
  "a batch whose ingest returned survives SIGKILL immediately afterwards",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "evumi-object-crash-"));
    try {
      const { child } = await writer(dir, "team-crash", 5, "committed 5");
      // No close(), no checkpoint: the commit itself must be durable before the ledger advances.
      child.kill("SIGKILL");
      await child.exited;
      const store = await reopen(dir);
      try {
        expect((await store.overview(crashScope("team-crash"))).events).toBe(5);
        expect(await store.ingest({ id: "team-crash-batch-5", teamId: "team-crash", events: [] })).toMatchObject({ duplicate: true });
      } finally { await store.close(); }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  },
  60000,
);

test.skipIf(!extensionDirectory)(
  "a node without the owner directory opens the same objects",
  async () => {
    const first = mkdtempSync(join(tmpdir(), "evumi-object-node-a-"));
    const second = mkdtempSync(join(tmpdir(), "evumi-object-node-b-"));
    try {
      const { child } = await writer(first, "team-move", 3, "committed 3");
      child.kill("SIGKILL");
      await child.exited;
      // Only the object root is shared, as a bucket prefix would be; owner.duckdb stays behind.
      cpSync(join(first, "objects"), join(second, "objects"), { recursive: true });
      const store = await reopen(second);
      try { expect((await store.overview(crashScope("team-move"))).events).toBe(3); } finally { await store.close(); }
    } finally {
      rmSync(first, { recursive: true, force: true });
      rmSync(second, { recursive: true, force: true });
    }
  },
  60000,
);

test.skipIf(!extensionDirectory)(
  "with two writers on one object root, every acknowledged batch survives",
  async () => {
    const a = mkdtempSync(join(tmpdir(), "evumi-object-writer-a-"));
    const b = mkdtempSync(join(tmpdir(), "evumi-object-writer-b-"));
    try {
      mkdirSync(join(a, "objects"));
      // Separate owner directories, one object root: two nodes on one bucket prefix.
      symlinkSync(join(a, "objects"), join(b, "objects"));
      const first = await writer(a, "team-split", 30, "committed 3", { EVUMI_FIXTURE_INTERVAL: "50", EVUMI_FIXTURE_PREFIX: "a" });
      const second = await writer(b, "team-split", 3, "opened", { EVUMI_FIXTURE_PREFIX: "b" });
      // One of the two aborts (the extension raises in whichever loses) and then hangs rather than
      // exits, so wait for the survivor, not for both.
      const finished = () => first.lines.includes("done") || second.lines.includes("done");
      for (const end = Date.now() + 20_000; !finished() && Date.now() < end;) await Bun.sleep(20);
      await Bun.sleep(200);
      first.child.kill("SIGKILL"); second.child.kill("SIGKILL");
      await Promise.all([first.child.exited, second.child.exited]);
      expect(finished()).toBe(true);
      const acknowledged = [
        ...first.lines.filter(l => l.startsWith("committed ")).map(l => `a-batch-${l.slice(10)}`),
        ...second.lines.filter(l => l.startsWith("committed ")).map(l => `b-batch-${l.slice(10)}`),
      ];
      rmSync(join(b, "objects"));
      const store = await reopen(a);
      try {
        expect((await store.overview(crashScope("team-split"))).events).toBe(acknowledged.length);
        for (const id of acknowledged)
          expect(await store.ingest({ id, teamId: "team-split", events: [] })).toMatchObject({ duplicate: true });
      } finally { await store.close(); }
    } finally {
      rmSync(a, { recursive: true, force: true });
      rmSync(b, { recursive: true, force: true });
    }
  },
  90000,
);
