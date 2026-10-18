import { expect, test } from "bun:test";
import { resolve } from "node:path";

// The hostile work runs in a fixture process with an external deadline. If a change
// moved regex matching back onto the event loop, the fixture would stall, be killed
// here, and fail this test instead of hanging the whole suite.
test("hostile User-Agents are bounded, counted as unclassified, and never block the collector", async () => {
  const fixture = resolve(import.meta.dir, "../../test-fixtures/hostile-agents.ts");
  const child = Bun.spawn([process.execPath, fixture], { stdout: "pipe", stderr: "pipe" });
  let killed = false;
  const deadline = setTimeout(() => { killed = true; child.kill(9); }, 20_000);
  const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  await child.exited;
  clearTimeout(deadline);
  expect(killed).toBe(false);
  expect(child.exitCode).toBe(0);
  // Warnings name the fallback only; no User-Agent text reaches logs.
  expect(stdout + stderr).not.toContain("Java Java");
  const result = JSON.parse(stdout.trim().split("\n").at(-1)!);

  // An 8,000-character input that backtracks for seconds in-process is killed at the timeout.
  expect(result.killed.value).toEqual({ bot: false, detector: null, label: null, status: "timeout" });
  expect(result.killed.ms).toBeLessThan(1500);
  expect(result.unboundedStats).toMatchObject({ timeout: 1, restarts: 1 });
  // The replacement process still applies the Plausible rule, its precedence and isbot comparison.
  expect(result.afterKill).toEqual([
    { bot: true, detector: "both", name: "Googlebot", status: "classified" },
    { bot: true, detector: "both", name: "Sogou Spider", status: "classified" },
    { bot: true, detector: "both", name: "Headless Chrome", status: "classified" },
    // A Matomo mobile-app client matched first, so Plausible would not call this Headless Chrome.
    { bot: false, detector: "isbot", name: "isbot: headless", status: "classified" },
    { bot: false, detector: "isbot", name: "isbot: sogou", status: "classified" },
    { bot: false, detector: null, name: null, status: "classified" },
    { bot: false, detector: "isbot", name: expect.stringMatching(/^isbot: /), status: "classified" },
    { bot: false, detector: null, name: null, status: "classified" },
    { bot: false, detector: null, name: null, status: "classified" },
  ]);
  // Default limits: over-long input never reaches the rules; a timeout is a fallback, not a bot.
  expect(result.tooLong.value.status).toBe("too_long");
  expect(result.tooLong.ms).toBeLessThan(50);
  expect(result.tightTimeout.value).toEqual({ bot: false, detector: null, label: null, status: "timeout" });
  expect(result.guarded).toBe("too_long");

  // Collector: unknown domains skip classification; hostile and human events are accepted and counted.
  expect(result.unknownDomainCalls).toBe(0);
  expect(result.collector.statuses).toEqual([202, 202, 202, 202, 202]);
  expect(result.collector.dropped).toEqual([null, null, null, null, null]);
  expect(result.collector.ms).toBeLessThan(3000);
  expect(result.maxLag).toBeLessThan(250);
  expect(result.receipts).toBe(5);
  // Explicit blocklists and named bots are still dropped and recorded.
  expect(result.blocked).toBe("1");
  expect(result.googlebot).toBe("1");
  expect(result.diagnostics).toContainEqual(["Known bot network", "blocklist"]);
  expect(result.diagnostics).toContainEqual(["Googlebot", "both"]);
  expect(result.health.uaClassifier).toMatchObject({ too_long: 1, timeout: 1 });
  expect(result.leaked).toBe(false);
}, 30_000);

test("unexpected exits back off between sequential requests and shutdown cancels delayed restarts", async () => {
  const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "../../test-fixtures/classifier-lifecycle.ts")], { stdout: "pipe", stderr: "pipe" });
  let killed = false;
  const deadline = setTimeout(() => { killed = true; child.kill(9); }, 15_000);
  try {
    const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    await child.exited;
    expect(killed).toBe(false);
    expect({ exitCode: child.exitCode, stderr: child.exitCode ? stderr : "" }).toEqual({ exitCode: 0, stderr: "" });
    const result = JSON.parse(stdout.trim());
    expect(result.sequentialBackoffMs).toBeGreaterThanOrEqual(1950);
    expect(result.closedRestartCount).toBe(0);
  } finally {
    clearTimeout(deadline);
    child.kill();
  }
}, 20_000);
