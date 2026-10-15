import { expect, test } from "bun:test";
import { selfTrackingPath } from "../../apps/web/src/lib/self-tracking";
test("self tracking omits tenant identities and excludes authorization routes", () => {
  expect(selfTrackingPath("/private-customer.test", "settings")).toBe("/:domain/settings");
  expect(selfTrackingPath("/private-customer.test", "private-property")).toBe("/:domain");
  expect(selfTrackingPath("/oauth/consent", "overview")).toBeNull();
  expect(selfTrackingPath("/api/auth/callback/google", "overview")).toBeNull();
  expect(selfTrackingPath("/sites", "overview")).toBe("/sites");
});

test("path-based reports keep tenant identities out of tracking", () => {
  for (const view of ["pages", "events", "sessions", "realtime", "seo", "bots"]) {
    expect(selfTrackingPath(`/private-customer.test/${view}`, "settings")).toBe(`/:domain/${view}`);
  }
  expect(selfTrackingPath("/private-customer.test/settings/ai")).toBe("/:domain/settings/ai");
  expect(selfTrackingPath("/private-customer.test/settings/imports/ga4")).toBe("/:domain/settings/imports/ga4");
  expect(selfTrackingPath("/private-customer.test/settings/private-value")).toBeNull();
  expect(selfTrackingPath("/private-customer.test/private-value")).toBeNull();
});
