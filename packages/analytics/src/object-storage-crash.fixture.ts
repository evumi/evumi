// Child process for object-storage.test.ts: commits batches and reports each one, then waits to be killed.
import { AnalyticsStore } from "./index";
import type { Receipt } from "@evumi/shared";

const [dir, teamId, count] = process.argv.slice(2) as [string, string, string];
const store = await AnalyticsStore.open(dir, {
  memoryLimit: "128MB", threads: 1, maxAttached: 1,
  extensionDirectory: process.env.EVUMI_OBJFS_EXTENSIONS,
  storage: { backend: "object-local" },
});
const now = Number(process.env.EVUMI_FIXTURE_NOW);
const interval = Number(process.env.EVUMI_FIXTURE_INTERVAL || 0);
const prefix = process.env.EVUMI_FIXTURE_PREFIX || teamId;
console.log("opened");
for (let i = 1; i <= Number(count); i++) {
  const event: Receipt = {
    id: `${prefix}-event-${i}`, teamId, siteId: "crash-site", sequence: String(i), receivedAt: now + i,
    visitorId: "visitor", previousVisitorId: "previous", name: "pageview", hostname: "example.test", pathname: `/p${i}`,
    props: {}, referrer: "", source: "", utmSource: "", utmMedium: "", utmCampaign: "", utmContent: "", utmTerm: "",
    browser: "Firefox", os: "Linux", device: "Desktop", country: "", scrollDepth: null, engagementTime: 0,
    interactive: true, revenue: null, trackerVersion: 1,
  };
  try {
    await store.ingest({ id: `${prefix}-batch-${i}`, teamId, events: [event] });
    console.log(`committed ${i}`);
    if (interval) await Bun.sleep(interval);
  } catch {
    console.log(`failed ${i}`);
    if (interval) await Bun.sleep(interval);
  }
}
console.log("done");
setInterval(() => {}, 1000);
