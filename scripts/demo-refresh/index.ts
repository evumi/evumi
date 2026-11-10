import { ControlDatabase } from "@evumi/db";
import { IngestQueue } from "@evumi/queue";
import { statsDate, statsDayStart } from "@evumi/shared";
import { assertDemoSite, demoMinute, demoVersion, minuteMs } from "./generator";
import { DemoCheckpoint } from "./checkpoint";

const expectedId = process.env.DEMO_SITE_ID;
if (!expectedId) throw new Error("DEMO_SITE_ID must explicitly select the existing demo site");
const db = new ControlDatabase(process.env.SQLITE_PATH || "./data/control.sqlite");
const queue = new IngestQueue(process.env.REDIS_URL || "redis://localhost:6379/0");
try {
  const site = db.reportSite(null, expectedId);
  assertDemoSite(site, expectedId);
  const now = Date.now(), end = Math.floor(now / minuteMs) * minuteMs;
  const start = statsDayStart(statsDate(now, site.timezone), site.timezone);
  const checkpoint = new DemoCheckpoint(db.sqlite, site.id, start);
  let count = 0, minutes = 0;
  while (checkpoint.state().next_minute < end && Date.now() - now < 40_000) {
    const health = await queue.status();
    if ((health.wait || 0) + (health.active || 0) + (health.delayed || 0) > 50 || (health.failed || 0) > 0)
      throw new Error("Demo refresh deferred while the ingestion queue is busy");
    const batch = checkpoint.prepare(time => demoMinute(site, time));
    for (let i = 0; i < batch.events.length; i += 64) await queue.enqueue(batch.events.slice(i, i + 64));
    checkpoint.complete(batch.minute, batch.events.length);
    count += batch.events.length; minutes++;
  }
  console.log(JSON.stringify({ site: site.domain, synthetic: true, dataset: demoVersion, queued: count, minutes, through: new Date(checkpoint.state().next_minute).toISOString(), caughtUp: checkpoint.state().next_minute >= end }));
} catch (error) {
  console.error(error instanceof Error && /^(Only |Demo |Initial )/.test(error.message) ? error.message : "Demo refresh failed; checkpoint retained for retry");
  process.exitCode = 1;
} finally { await queue.close(); db.close(); }
