import { expect, test } from "bun:test";
import { waitForRegistryIntegrity } from "../../scripts/registry-integrity";

test("allows delayed registry metadata after publication without republishing", async () => {
  const values = [null, null, "sha512-release"];
  const waits: number[] = [];
  await waitForRegistryIntegrity(async () => values.shift()!, "sha512-release", {
    attempts: 3,
    delayMs: 15_000,
    sleep: async (ms) => { waits.push(ms); },
  });
  expect(waits).toEqual([15_000, 15_000]);
  expect(values).toHaveLength(0);
});

test("fails immediately for different published bytes and permission errors", async () => {
  let waits = 0;
  const options = { sleep: async () => { waits++; } };
  await expect(waitForRegistryIntegrity(async () => "sha512-other", "sha512-release", options)).rejects.toThrow("integrity does not match");
  await expect(waitForRegistryIntegrity(async () => { throw new Error("permission denied"); }, "sha512-release", options)).rejects.toThrow("permission denied");
  expect(waits).toBe(0);
});

test("reports pending publication distinctly when registry processing takes too long", async () => {
  let reads = 0;
  await expect(waitForRegistryIntegrity(async () => { reads++; return null; }, "sha512-release", {
    attempts: 3, sleep: async () => {},
  })).rejects.toThrow("registry metadata is not available yet");
  expect(reads).toBe(3);
});
