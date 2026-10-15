import { expect, test } from "bun:test";
import { defaultPreferences } from "@evumi/shared";
import { excludes, matchesHostnameRule, validatePreferences } from "./settings";

test("CE hostname patterns preserve exact literals and anywhere wildcards on the parsed hostname", () => {
  const cases: [string, string, boolean][] = [
    ["example.test", "example.test", true], ["example.test", "evil-example.test", false],
    ["*.example.test", "a.b.example.test", true], ["*.example.test", "example.test", false],
    ["*.example.test", "a.example.test.evil", false], ["app*prod.test", "app-prod.test", true],
    ["app**prod.test", "appprod.test", true], ["app*prod.test", "prod-app.test", false],
    ["*", "any.test", true], ["a*a", "a", false], ["*a*a", "a", false],
    ["app(test).com", "apptest.com", false], ["app(test).com", "app(test).com", true],
    ["Example.test", "example.test", false], ["a?b.test", "axb.test", false],
  ];
  for (const [pattern, host, expected] of cases) expect(matchesHostnameRule(pattern, host)).toBe(expected);
  const prefs = validatePreferences(defaultPreferences(), {allowedHostnames: ["example.test"]});
  expect(excludes(prefs, {hostname: "example.test", pathname: "/"}, "127.0.0.1")).toBe(false);
  expect(excludes(prefs, {hostname: "www.example.test", pathname: "/"}, "127.0.0.1")).toBe(true);
  expect(excludes(prefs, {hostname: "shop.example.test", pathname: "/"}, "127.0.0.1")).toBe(true);
  // A hostile wildcard expression must not trigger exponential regex backtracking.
  expect(matchesHostnameRule("*a".repeat(100) + "b", "a".repeat(253))).toBe(false);
});

test("disabled, deny-all and local blocks remain distinct; malformed policy is rejected", () => {
  const input = {hostname: "example.test", pathname: "/", country: "DE"};
  expect(excludes(defaultPreferences(), input, "127.0.0.1")).toBe(false);
  const closed = validatePreferences(defaultPreferences(), {allowedHostnames: []});
  expect(excludes(closed, input, "127.0.0.1")).toBe(true);
  expect(excludes(validatePreferences(closed, {allowedHostnames: null}), input, "127.0.0.1")).toBe(false);
  for (const extra of [{blockedHostnames: ["example.test"]}, {blockedCountries: ["DE"]}, {blockedPages: ["/"]}])
    expect(excludes(validatePreferences(defaultPreferences(), {allowedHostnames: ["*"], ...extra}), input, "127.0.0.1")).toBe(true);
  for (const value of [false, "example.test", [null], [""], ["\n"], ["a\n.test"], ["a".repeat(251)], Array(101).fill("a.test")])
    expect(() => validatePreferences(defaultPreferences(), {allowedHostnames: value})).toThrow();
});
