import { expect, test } from "bun:test";
import {
  isPublicSelfTrackingPath,
  normalizeTrackingHostname,
  selfTrackingPageview,
  selfTrackingPath,
} from "../../apps/web/src/lib/self-tracking";
import { selfTrackingDomainFromEnv } from "../../apps/server/src/module/auth";

test("self tracking omits tenant identities and excludes authorization routes", () => {
  expect(selfTrackingPath("/private-customer.test", "settings")).toBe("/:domain/settings");
  expect(selfTrackingPath("/private-customer.test", "private-property")).toBe("/:domain");
  expect(selfTrackingPath("/oauth/consent", "overview")).toBeNull();
  expect(selfTrackingPath("/api/auth/callback/google", "overview")).toBeNull();
  expect(selfTrackingPath("/invitations/secret-token")).toBeNull();
  expect(selfTrackingPath("//evil.test/path")).toBeNull();
  expect(selfTrackingPath("/sites", "overview")).toBe("/sites");
  expect(selfTrackingPath("/sites/")).toBe("/sites");
  for (const bare of ["/share", "/teams", "/settings", "/oauth", "/api"]) {
    expect(selfTrackingPath(bare)).toBeNull();
  }
});

test("path-based reports, shares, teams, admin and docs keep tenant identities out of tracking", () => {
  for (const view of ["pages", "events", "sessions", "realtime", "retention", "seo", "bots"]) {
    expect(selfTrackingPath(`/private-customer.test/${view}`, "settings")).toBe(`/:domain/${view}`);
    expect(selfTrackingPath(`/share/abc123/${view}`)).toBe(`/share/:publicSiteId/${view}`);
  }
  expect(selfTrackingPath("/share/abc123")).toBe("/share/:publicSiteId");
  expect(selfTrackingPath("/share/foo")).toBeNull();
  expect(selfTrackingPath("/share/abc123/settings")).toBeNull();
  expect(selfTrackingPath("/private-customer.test/settings/ai")).toBe("/:domain/settings/ai");
  expect(selfTrackingPath("/private-customer.test/settings/annotations")).toBe("/:domain/settings/annotations");
  expect(selfTrackingPath("/private-customer.test/settings/imports/ga4")).toBe("/:domain/settings/imports/ga4");
  expect(selfTrackingPath("/private-customer.test/settings/imports/umami")).toBe("/:domain/settings/imports/umami");
  expect(selfTrackingPath("/private-customer.test/settings/private-value")).toBeNull();
  expect(selfTrackingPath("/private-customer.test/private-value")).toBeNull();
  expect(selfTrackingPath("/acme-corp/sites")).toBe("/:teamSlug/sites");
  expect(selfTrackingPath("/acme-corp/rollup")).toBe("/:teamSlug/rollup");
  expect(selfTrackingPath("/teams/team_123/settings")).toBe("/teams/:teamId/settings");
  for (const section of ["members", "integrations", "notifications", "agents"]) {
    expect(selfTrackingPath(`/teams/team_123/settings/${section}`)).toBe(`/teams/:teamId/settings/${section}`);
  }
  expect(selfTrackingPath("/settings/admin/email")).toBe("/settings/admin/email");
  expect(selfTrackingPath("/docs")).toBe("/docs");
  expect(selfTrackingPath("/docs/")).toBe("/docs");
  expect(selfTrackingPath("/docs/guides/quickstart")).toBe("/docs/guides/quickstart");
  expect(selfTrackingPath("/docs/api/post_api_v2_query")).toBe("/docs/api/post_api_v2_query");
  expect(selfTrackingPath("/docs/index")).toBeNull();
  expect(selfTrackingPath("/docs/not-a-real-doc")).toBeNull();
});

test("selfTrackingPageview keeps SPA pathnames distinct and captures attribution only for public entries", () => {
  expect(isPublicSelfTrackingPath("/")).toBe(true);
  expect(isPublicSelfTrackingPath("/docs/guides/mcp")).toBe(true);
  expect(isPublicSelfTrackingPath("/sites")).toBe(true);
  expect(isPublicSelfTrackingPath("/:domain")).toBe(false);
  expect(isPublicSelfTrackingPath("/share/:publicSiteId")).toBe(false);
  expect(isPublicSelfTrackingPath("/settings/profile")).toBe(false);

  expect(selfTrackingPageview("https://evumi.dev", "/", "?utm_source=github&view=1", true)).toEqual({
    url: "https://evumi.dev/?utm_source=github&view=1",
    routeTemplate: "/",
    captureReferrer: true,
  });
  expect(selfTrackingPageview("https://evumi.dev", "/docs/guides/mcp", "ref=hn", true)).toEqual({
    url: "https://evumi.dev/docs/guides/mcp?ref=hn",
    routeTemplate: "/docs/guides/mcp",
    captureReferrer: true,
  });
  // Private landing prevents retroactive referrer leakage after navigating to a public page.
  expect(selfTrackingPageview("https://evumi.dev", "/", "?utm_source=x", false)).toEqual({
    url: "https://evumi.dev/?utm_source=x",
    routeTemplate: "/",
    captureReferrer: false,
  });
  // Distinct tenant paths keep distinct URLs for SPA dedup while omitting query strings and referrer.
  const first = selfTrackingPageview("https://evumi.dev", "/alpha.test", "?period=7d&utm_source=leak", true);
  const second = selfTrackingPageview("https://evumi.dev", "/beta.test", "?period=30d", true);
  expect(first).toEqual({ url: "https://evumi.dev/alpha.test", routeTemplate: "/:domain", captureReferrer: false });
  expect(second).toEqual({ url: "https://evumi.dev/beta.test", routeTemplate: "/:domain", captureReferrer: false });
  expect(selfTrackingPageview("https://evumi.dev", "/alpha.test", "?view=pages", true)).toBeNull();
  expect(selfTrackingPageview("https://evumi.dev", "/share/abc123", "?view=pages", true)).toBeNull();
});

test("SELF_TRACKING_DOMAIN normalizes case, whitespace, URLs and www prefix", () => {
  expect(selfTrackingDomainFromEnv(undefined)).toBeNull();
  expect(selfTrackingDomainFromEnv("   ")).toBeNull();
  expect(selfTrackingDomainFromEnv("Evumi.Dev")).toBe("evumi.dev");
  expect(selfTrackingDomainFromEnv(" https://www.evumi.dev/ ")).toBe("evumi.dev");
  expect(selfTrackingDomainFromEnv("evumi.dev/")).toBe("evumi.dev");
  expect(selfTrackingDomainFromEnv("evumi.dev/path")).toBeNull();
  expect(selfTrackingDomainFromEnv("https://evumi.dev/path")).toBeNull();
  expect(selfTrackingDomainFromEnv("https://user:pass@evumi.dev")).toBeNull();
  expect(selfTrackingDomainFromEnv("evumi.dev,www.evumi.dev")).toBeNull();
  expect(selfTrackingDomainFromEnv("user@evumi.dev")).toBeNull();
  expect(normalizeTrackingHostname("WWW.EVUMI.DEV")).toBe("evumi.dev");
});
