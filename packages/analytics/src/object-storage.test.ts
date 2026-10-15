import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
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
