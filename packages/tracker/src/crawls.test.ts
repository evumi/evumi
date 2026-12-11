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
  expect(body.records[0]).toMatchObject({ path: "/a", status: 200, ip: "20.125.66.80", bytes: 10 });
  expect(String(calls[0]!.init.body)).not.toContain("token=secret");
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

test("respects Retry-After on 429/503 and reuses one active flush promise during outages", async () => {
  let attempt = 0;
  let releaseFirst!: () => void;
  const firstPending = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const timestamps: number[] = [];
  const reporter = createCrawlReporter({
    ...options,
    batchSize: 1,
    attempts: 2,
    fetch: (async () => {
      timestamps.push(Date.now());
      attempt++;
      if (attempt === 1) {
        await firstPending;
        return new Response("{}", { status: 429, headers: { "retry-after": "0" } });
      }
      return new Response("{}", { status: 202 });
    }) as unknown as typeof fetch,
  });
  reporter.record({ path: "/docs?secret=1#frag", status: 200, userAgent: GPT });
  const p1 = reporter.flush();
  const p2 = reporter.flush();
  // Concurrent flush calls share the same active promise rather than chaining unbounded .then() nodes.
  expect(p2).toBe(p1);
  releaseFirst();
  await p1;
  expect(attempt).toBe(2);
  // Retry-After: 0 retried right away rather than waiting 500ms.
  expect(timestamps[1]! - timestamps[0]!).toBeLessThan(300);
});
