import { expect, test } from "bun:test";
import {
  approvalScopes,
  canApproveSdk,
  defaultTeamId,
  isSdkConsentSearch,
  sdkConsentContextPath,
  toggleId,
  type SdkConsentTeam,
} from "./sdk-consent";

const origin = "https://evumi.example";
const sdkSearch = "client_id=ig_client&resource=https%3A%2F%2Fevumi.example%2Fapi%2Fsdk&scope=reports%3Aread+sites%3Awrite&state=s&evumi_site_hint=example.com";
const mcpSearch = "client_id=mcp&resource=https%3A%2F%2Fevumi.example%2Fapi%2Fmcp&scope=analytics%3Aread";

test("only the SDK resource enters the SDK consent flow", () => {
  expect(isSdkConsentSearch(sdkSearch, origin)).toBe(true);
  expect(isSdkConsentSearch(mcpSearch, origin)).toBe(false);
  expect(isSdkConsentSearch("client_id=x", origin)).toBe(false);
  expect(isSdkConsentSearch(sdkSearch, "https://other.example")).toBe(false);
});

test("context path forwards only the client, scope and site hint", () => {
  const path = sdkConsentContextPath(sdkSearch);
  const params = new URLSearchParams(path.split("?")[1]);
  expect(path.startsWith("/api/sdk/consent/context?")).toBe(true);
  expect([...params.keys()].sort()).toEqual(["client_id", "evumi_site_hint", "scope"]);
  expect(params.get("scope")).toBe("reports:read sites:write");
  expect(params.get("evumi_site_hint")).toBe("example.com");
});

const teams: SdkConsentTeam[] = [
  { id: "a", name: "A", sites: [], preselectedSiteIds: [] },
  { id: "b", name: "B", sites: [{ id: "s1", domain: "example.com" }], preselectedSiteIds: ["s1"] },
];

test("default team is the first team with a preselected site", () => {
  expect(defaultTeamId(teams)).toBe("b");
  expect(defaultTeamId(teams.slice(0, 1))).toBe("a");
  expect(defaultTeamId([])).toBeNull();
});

test("toggleId adds and removes without duplicates", () => {
  expect(toggleId(["a"], "b", true)).toEqual(["a", "b"]);
  expect(toggleId(["a", "b"], "b", true)).toEqual(["a", "b"]);
  expect(toggleId(["a", "b"], "a", false)).toEqual(["b"]);
});

test("sites:write is granted only when explicitly checked", () => {
  const requested = ["reports:read", "sites:write", "offline_access"];
  expect(approvalScopes(requested, false)).toEqual(["reports:read", "offline_access"]);
  expect(approvalScopes(requested, true)).toEqual(requested);
});

test("approval needs a team and at least one site", () => {
  expect(canApproveSdk(null, ["s1"])).toBe(false);
  expect(canApproveSdk("b", [])).toBe(false);
  expect(canApproveSdk("b", ["s1"])).toBe(true);
});

test("without a site for the host's domain only creating it can be approved", () => {
  expect(canApproveSdk("team", [], true, false)).toBe(false);
  expect(canApproveSdk("team", [], true, true)).toBe(true);
  expect(canApproveSdk(null, [], true, true)).toBe(false);
  expect(canApproveSdk("team", ["site"])).toBe(true);
});
