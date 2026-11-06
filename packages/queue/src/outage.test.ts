import { expect, test } from "bun:test";
import { outage } from "./outage";

test("an outage logs its start and end once and backs off", () => {
  const lines: unknown[][] = [];
  const o = outage("Team queue scheduling", 100, 5000, {
    error: (...a: unknown[]) => void lines.push(a),
  });
  expect(o.ok(0)).toBe(100);
  const refused = Object.assign(
    new Error("connect ECONNREFUSED 10.0.0.5:6379"),
    {
      code: "ECONNREFUSED",
    },
  );
  const delays = [1, 2, 3, 4, 5, 6, 7].map((i) => o.fail(refused, 1000 + i));
  expect(delays).toEqual([100, 200, 400, 800, 1600, 3200, 5000]);
  expect(o.ok(8000)).toBe(100);
  expect(lines).toEqual([
    ["Team queue scheduling failed (repeats are not logged)", "ECONNREFUSED"],
    ["Team queue scheduling recovered after 7 failed attempts in 6999 ms"],
  ]);
  expect(JSON.stringify(lines)).not.toContain("10.0.0.5");
  o.fail(new Error("Queue discovery failed"), 9000);
  expect(lines[2]).toEqual([
    "Team queue scheduling failed (repeats are not logged)",
    "Error",
  ]);
  // No success reported, but quiet long enough: the next failure is a new outage.
  o.fail(new Error("Queue discovery failed"), 9000 + 29999);
  expect(lines).toHaveLength(3);
  expect(o.fail(new Error("again"), 9000 + 29999 + 30000)).toBe(100);
  expect(lines).toHaveLength(4);
});
