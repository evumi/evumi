import { describe, expect, test } from "bun:test";
import { createHostClient, createSessionClient, type FetchLike } from "./clients";
import { EvumiError } from "./errors";
import { hostState, overview } from "../test/fakes";

function recorder(respond: (url: string, init?: RequestInit) => Response) {
  const calls: { url: string; method: string; body: unknown }[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    calls.push({ url, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return respond(url, init);
  };
  return { calls, fetchImpl };
}

const scope = { start: 1_000, end: 2_000, interval: "day" as const };

describe("session client", () => {
  test("posts reports to the site-scoped endpoint", async () => {
    const { calls, fetchImpl } = recorder(() => Response.json(overview));
    const client = createSessionClient({ base: "https://panel.example.test/api/sdk/v1/", siteId: "site_1", fetch: fetchImpl });
    await client.query("overview", scope, { signal: new AbortController().signal });
    expect(calls[0]).toEqual({
      url: "https://panel.example.test/api/sdk/v1/sites/site_1/reports/overview",
      method: "POST",
      body: scope,
    });
  });

  test("loads the site summary with GET", async () => {
    const { calls, fetchImpl } = recorder(() => Response.json({ id: "site_1" }));
    const client = createSessionClient({ base: "https://panel.example.test/api/sdk/v1", siteId: "site_1", fetch: fetchImpl });
    await client.site();
    expect(calls[0]?.url).toBe("https://panel.example.test/api/sdk/v1/sites/site_1");
    expect(calls[0]?.method).toBe("GET");
  });

  test("surfaces error envelopes as EvumiError", async () => {
    const { fetchImpl } = recorder(
      () => Response.json({ error: { code: "not_found", message: "no site" } }, { status: 404 }),
    );
    const client = createSessionClient({ base: "https://panel.example.test/api/sdk/v1", siteId: "x", fetch: fetchImpl });
    const failure = await client.site().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(EvumiError);
    expect((failure as EvumiError).code).toBe("not_found");
  });
});

describe("host client", () => {
  const base = "https://host.example.test/api/evumi";

  test("routes connect, bind, unbind and discover to the contract paths", async () => {
    const { calls, fetchImpl } = recorder(() => Response.json(hostState()));
    const client = createHostClient({ base, fetch: fetchImpl });
    await client.connect({ providerId: "cloud", returnTo: "https://host.example.test/reports" }).catch(() => undefined);
    await client.bind({ siteId: "site_1" });
    await client.unbind();
    await client.discover();
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      "POST https://host.example.test/api/evumi/connect",
      "POST https://host.example.test/api/evumi/bind",
      "DELETE https://host.example.test/api/evumi",
      "POST https://host.example.test/api/evumi/discover",
    ]);
  });

  test("queries cards under the host base without session credentials", async () => {
    const { calls, fetchImpl } = recorder(() => Response.json(overview));
    const client = createHostClient({ base, fetch: fetchImpl });
    await client.query("breakdown/source", scope, { signal: new AbortController().signal });
    expect(calls[0]?.url).toBe("https://host.example.test/api/evumi/reports/breakdown/source");
  });
});
