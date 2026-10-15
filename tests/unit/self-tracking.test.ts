import { expect, test } from "bun:test";
import { selfTrackingPath } from "../../apps/web/src/lib/self-tracking";
test("self tracking omits tenant identities and excludes authorization routes", () => {
  expect(selfTrackingPath("/private-customer.test", "settings")).toBe("/:domain/settings");
  expect(selfTrackingPath("/private-customer.test", "private-property")).toBe("/:domain");
  expect(selfTrackingPath("/oauth/consent", "overview")).toBeNull();
  expect(selfTrackingPath("/api/auth/callback/google", "overview")).toBeNull();
  expect(selfTrackingPath("/sites", "overview")).toBe("/sites");
});
