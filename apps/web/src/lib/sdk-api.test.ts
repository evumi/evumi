import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  fetchSdkConsentContext,
  fetchTeamIntegrations,
  revokeTeamIntegration,
  submitSdkConsent,
  updateIntegrationSites,
} from "./sdk-api";

type Call = { url: string; method: string; body: unknown };
const realFetch = globalThis.fetch;
let calls: Call[] = [];
let reply: unknown = {};

beforeEach(() => {
  calls = [];
  reply = {};
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push({
      url,
      method: init?.method ?? "GET",
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    return Response.json(reply);
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

test("consent context and submit use the SDK consent endpoints", async () => {
  await fetchSdkConsentContext("client_id=ig_1&scope=reports%3Aread&evumi_site_hint=x.com");
  reply = { redirectUri: "https://host.example/cb?code=1" };
  const result = await submitSdkConsent({
    oauth_query: "client_id=ig_1",
    accept: true,
    teamId: "t1",
    siteIds: ["s1"],
    scopes: ["reports:read"],
  });
  expect(calls[0]).toEqual({ url: "/api/sdk/consent/context?client_id=ig_1&scope=reports%3Aread&evumi_site_hint=x.com", method: "GET", body: undefined });
  expect(calls[1]).toEqual({
    url: "/api/sdk/consent",
    method: "POST",
    body: { oauth_query: "client_id=ig_1", accept: true, teamId: "t1", siteIds: ["s1"], scopes: ["reports:read"] },
  });
  expect(result.redirectUri).toBe("https://host.example/cb?code=1");
});

test("integration calls target the team-scoped paths", async () => {
  reply = { items: [] };
  await fetchTeamIntegrations("t1");
  reply = {};
  await updateIntegrationSites("t1", "ig_9", ["s2"]);
  await revokeTeamIntegration("t1", "ig_9");
  expect(calls.map(({ url, method, body }) => ({ url, method, body }))).toEqual([
    { url: "/api/teams/t1/integrations", method: "GET", body: undefined },
    { url: "/api/teams/t1/integrations/ig_9", method: "PATCH", body: { siteIds: ["s2"] } },
    { url: "/api/teams/t1/integrations/ig_9", method: "DELETE", body: undefined },
  ]);
});
