import { test, expect } from "bun:test";
import { ControlDatabase } from "@evumi/db";
import { GoogleIntegration, seal, unseal, propertyMatches } from "./google";
import { randomBytes } from "node:crypto";
test("Google credential encryption authenticates site binding and rejects tampering", () => {
  const key = randomBytes(32),
    tokens = {
      access_token: "access",
      refresh_token: "refresh",
      expires_at: 0,
      scope: "readonly",
    },
    cipher = seal(tokens, key, "site-a");
  expect(cipher).not.toContain("refresh");
  expect(unseal<typeof tokens>(cipher, key, "site-a")).toEqual(tokens);
  expect(() => unseal(cipher, key, "site-b")).toThrow();
  expect(propertyMatches("sc-domain:example.com", "a.example.com")).toBe(true);
  expect(propertyMatches("sc-domain:example.com", "notexample.com")).toBe(
    false,
  );
});
test("Google OAuth state is bound to user/site, single use; reports require verified matching property", async () => {
  const env = { ...process.env },
    key = randomBytes(32);
  process.env.GOOGLE_CLIENT_ID = "test-client";
  process.env.GOOGLE_CLIENT_SECRET = "test-secret";
  process.env.TOKEN_ENCRYPTION_KEY = key.toString("base64");
  const db = new ControlDatabase(":memory:");
  try {
    for (const id of ["owner", "viewer", "other"])
      db.sqlite
        .query(
          "INSERT INTO user(id,name,email,created_at,updated_at) VALUES (?,?,?,?,?)",
        )
        .run(id, id, id + "@example.test", 1, 1);
    const team = db.createTeam("owner", "Example"),
      site = db.createSite("owner", team.id, "example.com", "UTC");
    db.sqlite
      .query("INSERT INTO memberships(team_id,user_id,role) VALUES (?,?,?)")
      .run(team.id, "viewer", "viewer");
    const requests: { url: string; body: any }[] = [];
    const google = new GoogleIntegration(
      db,
      "http://localhost:8787",
      async (url, init) => {
        requests.push({ url, body: init?.body });
        if (url.endsWith("/token"))
          return Response.json({
            access_token: "access",
            refresh_token: "refresh",
            expires_in: 3600,
            scope: "https://www.googleapis.com/auth/webmasters.readonly",
          });
        if (url.endsWith("/sites"))
          return Response.json({
            siteEntry: [
              {
                siteUrl: "sc-domain:example.com",
                permissionLevel: "siteOwner",
              },
              {
                siteUrl: "sc-domain:private.com",
                permissionLevel: "siteOwner",
              },
            ],
          });
        return Response.json({
          rows: [
            {
              keys: ["foo"],
              clicks: 5,
              impressions: 100,
              ctr: 0.05,
              position: 2,
            },
          ],
        });
      },
    );
    expect(() => google.start("viewer", site.id)).toThrow();
    const auth = new URL(google.start("owner", site.id).url),
      state = auth.searchParams.get("state")!;
    expect(auth.searchParams.get("code_challenge_method")).toBe("S256");
    await expect(
      google.callbackResult("other", { state, code: "test" }),
    ).rejects.toThrow("过期");
    expect(
      await google.callbackResult("owner", { state, code: "test" }),
    ).toBe(`http://localhost:8787/${site.domain}/seo`);
    await expect(
      google.callbackResult("owner", { state, code: "test" }),
    ).rejects.toThrow("过期");
    expect(await google.properties("owner", site.id)).toHaveLength(1);
    await expect(
      google.selectProperty("owner", site.id, "sc-domain:private.com"),
    ).rejects.toThrow();
    await google.selectProperty("owner", site.id, "sc-domain:example.com");
    const result: any = await google.report("viewer", site.id, {
      startDate: "2026-10-01",
      endDate: "2026-10-14",
    });
    expect(result.summary.clicks).toBe(5);
    expect(
      requests.filter((r) => r.url.includes("searchAnalytics")).length,
    ).toBe(3);
    const filter = JSON.parse(
      requests.find((r) => r.url.includes("searchAnalytics"))!.body,
    ).dimensionFilterGroups[0].filters[0];
    expect(filter.dimension).toBe("page");
    const hostname = new RegExp(filter.expression);
    expect(hostname.test("https://example.com/docs")).toBe(true);
    expect(hostname.test("https://private.example.com/docs")).toBe(false);
    expect(hostname.test("https://example.com.attacker.test/docs")).toBe(false);
    const filteredInput = {
      startDate: "2026-10-01", endDate: "2026-10-14", dimension: "page", type: "image", limit: 1, offset: 2,
      filters: [{ dimension: "country", operator: "equals", expression: "CHN" }],
    };
    await google.report("viewer", site.id, filteredInput);
    const filteredRequests = requests.filter(r => r.url.includes("searchAnalytics")).slice(-3).map(r => JSON.parse(r.body));
    for (const request of filteredRequests) {
      expect(request.type).toBe("image");
      expect(request.dimensionFilterGroups[0].filters).toEqual([filter, ...filteredInput.filters]);
    }
    expect(filteredRequests[2]).toMatchObject({ dimensions: ["page"], startRow: 2, rowLimit: 2 });
    const count = requests.length;
    await google.report("viewer", site.id, filteredInput);
    expect(requests).toHaveLength(count);
    await google.report("viewer", site.id, { ...filteredInput, filters: [{ dimension: "country", operator: "equals", expression: "USA" }] });
    expect(requests).toHaveLength(count + 3);
    for (const changes of [{ limit: 101 }, { offset: -1 }, { endDate: "2026-09-30" }, { startDate: "2026-02-30" }, { filters: [{ dimension: "sql", operator: "equals", expression: "x" }] }])
      await expect(google.report("viewer", site.id, { ...filteredInput, ...changes })).rejects.toThrow();
    expect(requests).toHaveLength(count + 3);
    await expect(
      google.report("other", site.id, {
        startDate: "2026-10-01",
        endDate: "2026-10-14",
      }),
    ).rejects.toThrow();
    const cardScope = {startDate:"2026-09-01",endDate:"2026-09-07",filters:filteredInput.filters};
    const beforeCards = requests.length;
    const overviewCard: any = await google.reportOverview("viewer",site.id,cardScope);
    expect(overviewCard.summary.clicks).toBe(5);
    expect(overviewCard.rows).toBeUndefined();
    expect(requests).toHaveLength(beforeCards+2);
    const rowsCard: any = await google.reportBreakdown("viewer",site.id,{...cardScope,dimension:"page",offset:0,limit:1},"country");
    expect(rowsCard.rows).toHaveLength(1);
    expect(rowsCard.summary).toBeUndefined();
    expect(requests).toHaveLength(beforeCards+3);
    expect(JSON.parse(requests.at(-1)!.body)).toMatchObject({dimensions:["country"],rowLimit:2,startRow:0});
    await google.reportBreakdown("viewer",site.id,{...cardScope,offset:1,limit:1},"country");
    expect(requests).toHaveLength(beforeCards+4);
    // A table page/search cannot force overview to recompute or change its filters.
    await google.reportOverview("viewer",site.id,{...cardScope,dimension:"country",offset:1,search:"CN"});
    expect(requests).toHaveLength(beforeCards+4);
    for (const request of requests.slice(beforeCards))
      expect(JSON.parse(request.body).dimensionFilterGroups[0].filters).toEqual([filter,...cardScope.filters]);
    await expect(google.reportOverview("other",site.id,cardScope)).rejects.toThrow();
    await expect(google.reportBreakdown("other",site.id,cardScope,"country")).rejects.toThrow();
    expect(requests).toHaveLength(beforeCards+4);
    expect(() => google.disconnect("viewer", site.id)).toThrow();
    google.disconnect("owner", site.id);
    expect(google.status("owner", site.id).connected).toBe(false);
  } finally {
    db.close();
    for (const k of [
      "GOOGLE_CLIENT_ID",
      "GOOGLE_CLIENT_SECRET",
      "TOKEN_ENCRYPTION_KEY",
    ]) {
      if (env[k] === undefined) delete process.env[k];
      else process.env[k] = env[k];
    }
  }
});
