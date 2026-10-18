import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createAgentClassifier, type AgentClassifier } from "../src/services/ua-classifier";

const dir = mkdtempSync(join(tmpdir(), "evumi-classifier-lifecycle-"));
const classifiers: AgentClassifier[] = [];
const crash = join(dir, "crash.ts"), hang = join(dir, "hang.ts");
writeFileSync(crash, 'process.on("message", () => process.exit(2)); process.send!({ ready: true });');
writeFileSync(hang, 'setInterval(() => {}, 1000);');
const create = (options: Parameters<typeof createAgentClassifier>[0]) => {
  const classifier = createAgentClassifier(options); classifiers.push(classifier); return classifier;
};
try {
  // Each unexpected exit leaves no queued work. The next request must still back off.
  const sequential = create({ entry: crash, maxWaitMs: 3000 });
  assert.equal((await sequential.classify("first")).status, "unavailable");
  const start = performance.now();
  for (let i = 0; i < 2; i++) assert.equal((await sequential.classify(`next-${i}`)).status, "unavailable");
  const elapsed = performance.now() - start;
  assert(elapsed >= 1950, `Unexpected exits restarted without backoff: ${elapsed}ms`);
  assert.equal(sequential.stats().restarts, 2);
  sequential.close();

  // Closing during a delayed restart resolves all waiters and cancels the scheduled spawn.
  const delayed = create({ entry: crash, maxWaitMs: 3000 });
  assert.equal((await delayed.classify("first")).status, "unavailable");
  const pending = [delayed.classify("queued-a"), delayed.classify("queued-b")];
  delayed.close();
  assert((await Promise.all(pending)).every(r => r.status === "unavailable"));
  await Bun.sleep(1100);
  assert.equal(delayed.stats().restarts, 0);

  const neverReady = create({ entry: hang, maxWaitMs: 100 });
  assert.equal((await neverReady.classify("waiting")).status, "overloaded");
  const startupPending = neverReady.classify("close-before-ready");
  neverReady.close();
  assert.equal((await startupPending).status, "unavailable");
  console.log(JSON.stringify({ sequentialBackoffMs: Math.round(elapsed), closedRestartCount: delayed.stats().restarts }));
} finally {
  for (const classifier of classifiers) classifier.close();
  rmSync(dir, { recursive: true, force: true });
}
