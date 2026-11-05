import { describe, expect, test } from "bun:test";
import { hostState } from "../../test/fakes";
import { evumiReportUrl, evumiSiteUrl } from "./open-in-evumi";

const connection = { id: "conn_1", providerId: "cloud", team: { id: "t", name: "Team" }, scopes: ["reports:read"], status: "active" as const };
const provider = { id: "cloud", name: "Evumi Cloud", url: "https://cloud.example.test//", kind: "managed" as const, trusted: true, recommended: true };

describe("evumiSiteUrl", () => {
  test("joins the connected provider's URL and the bound domain", () => {
    expect(evumiSiteUrl(hostState({ providers: [provider], connection }))).toBe("https://cloud.example.test/example.com");
  });

  test("is undefined when the connected provider is not listed", () => {
    expect(evumiSiteUrl(hostState({ providers: [], connection }))).toBeUndefined();
  });

  test("is undefined for a provider URL that is not a web origin", () => {
    const bad = { ...provider, url: "javascript:alert(1)" };
    expect(evumiSiteUrl(hostState({ providers: [bad], connection }))).toBeUndefined();
  });

  test("is undefined without a connection", () => {
    expect(evumiSiteUrl(hostState({ providers: [provider], connection: null }))).toBeUndefined();
  });
});

describe("evumiReportUrl", () => {
  const base = "https://cloud.example.test/example.com";

  test("adds the period Evumi shares with the SDK range", () => {
    expect(evumiReportUrl(base, { preset: "12mo" })).toBe(`${base}?period=12mo`);
  });

  test("keeps the 28-day range", () => {
    expect(evumiReportUrl(base, { preset: "28d" })).toBe(`${base}?period=28d`);
  });

  test("passes custom date ranges through", () => {
    expect(evumiReportUrl(base, { start: "2026-10-01", end: "2026-10-31" })).toBe(
      `${base}?period=custom&from=2026-10-01&to=2026-10-31`,
    );
  });
});
