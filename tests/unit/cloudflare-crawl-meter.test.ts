import { expect, spyOn, test } from "bun:test";
import worker from "../../deploy/cloudflare-crawl-meter/worker";

const env = { EVUMI_API_HOST: "https://stats.test", EVUMI_SITE: "site.test", EVUMI_CRAWL_KEY: "evumi_fixture" };
const GPT = "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2; +https://openai.com/gptbot)";

test("the site is served unchanged and AI crawler requests are reported in batches without the visitor waiting", async () => {
  const reports: { url: string; auth: string | null; body: any }[] = [];
  const spy = spyOn(globalThis, "fetch").mockImplementation((async (input: Request | string, init?: RequestInit) => {
    if (typeof input === "string") {
      reports.push({ url: input, auth: new Headers(init?.headers).get("authorization"), body: JSON.parse(String(init?.body)) });
      return new Response("{}", { status: 202 });
    }
    return new Response("page", { status: input.url.endsWith("/missing") ? 404 : 200, headers: { "content-length": "4" } });
  }) as typeof fetch);
  const tasks: Promise<unknown>[] = [];
  const ctx = { waitUntil: (task: Promise<unknown>) => { tasks.push(task); } };
  try {
    const human = await worker.fetch(new Request("https://site.test/a", { headers: { "user-agent": "Mozilla/5.0 Safari/605.1.15" } }), env, ctx);
    expect(await human.text()).toBe("page");
    for (let i = 0; i < 19; i++) await worker.fetch(new Request(`https://site.test/p${i}?secret=1`, { headers: { "user-agent": GPT, "cf-connecting-ip": "20.125.66.80" } }), env, ctx);
    expect(tasks).toHaveLength(0);
    const last = await worker.fetch(new Request("https://site.test/missing", { headers: { "user-agent": GPT } }), env, ctx);
    expect(last.status).toBe(404);
    expect(tasks).toHaveLength(1);
    await Promise.all(tasks);
    expect(reports).toHaveLength(1);
    expect(reports[0]!.url).toBe("https://stats.test/api/v1/crawls");
    expect(reports[0]!.auth).toBe("Bearer evumi_fixture");
    expect(reports[0]!.body.site_id).toBe("site.test");
    expect(reports[0]!.body.records).toHaveLength(20);
    expect(reports[0]!.body.records.at(-1)).toMatchObject({ path: "/missing", status: 404 });
  } finally {
    spy.mockRestore();
  }
});
