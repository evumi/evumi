import { expect, test } from "bun:test";
import { createCrawlReporter, looksLikeAiCrawler } from "./crawls";

const GPT = "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2; +https://openai.com/gptbot)";
const options = { domain: "example.com", apiHost: "https://stats.example.com/_evumi", apiKey: "evumi_test", flushIntervalMs: 0 };

test("only likely AI crawlers are queued and batches go to the crawl endpoint with the key", async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const reporter = createCrawlReporter({ ...options, fetch: (async (url: string, init: RequestInit) => { calls.push({ url: String(url), init }); return new Response("{}", { status: 202 }); }) as unknown as typeof fetch });
  reporter.record({ path: "/a?token=secret", status: 200, userAgent: GPT, ip: "20.125.66.80", bytes: 10 });
  reporter.record({ path: "/b", status: 200, userAgent: "Mozilla/5.0 (Macintosh) Safari/605.1.15" });
  await reporter.close();
  expect(calls).toHaveLength(1);
  expect(calls[0]!.url).toBe("https://stats.example.com/_evumi/api/v1/crawls");
  expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe("Bearer evumi_test");
  const body = JSON.parse(String(calls[0]!.init.body));
  expect(body.site_id).toBe("example.com");
  expect(body.records).toHaveLength(1);
  expect(body.records[0]).toMatchObject({ path: "/a?token=secret", status: 200, ip: "20.125.66.80", bytes: 10 });
  expect(looksLikeAiCrawler("Mozilla/5.0 Safari")).toBe(false);
});

test("a failed batch is retried with the same batch id and then dropped without throwing", async () => {
  const ids: string[] = [], errors: string[] = [];
  const reporter = createCrawlReporter({ ...options, attempts: 2, onError: (e) => errors.push(e.message), fetch: (async (_url: string, init: RequestInit) => { ids.push(JSON.parse(String(init.body)).batch_id); return new Response("{}", { status: 503 }); }) as unknown as typeof fetch });
  reporter.record({ path: "/a", status: 200, userAgent: GPT });
  await reporter.flush();
  expect(ids).toHaveLength(2);
  expect(new Set(ids).size).toBe(1);
  expect(errors).toEqual(["A crawl batch was dropped after repeated failures"]);
});

test("a rejected batch is not retried and the queue is bounded", async () => {
  let calls = 0;
  const reporter = createCrawlReporter({ ...options, batchSize: 1, maxQueue: 1, fetch: (async () => { calls++; return new Response("{}", { status: 401 }); }) as unknown as typeof fetch });
  reporter.record({ path: "/a", status: 200, userAgent: GPT });
  await reporter.flush();
  expect(calls).toBe(1);
  expect(() => createCrawlReporter({ ...options, apiKey: "" })).toThrow();
});
