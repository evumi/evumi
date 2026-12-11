import { createCrawlReporter, type CrawlReporter } from "@evumi/tracker/server";

/**
 * Sits in front of your site (a route on your zone), serves every request unchanged and reports
 * AI crawler requests to Evumi. This is not the Evumi gateway: that one fronts the Evumi origin.
 * Secrets: wrangler secret put EVUMI_CRAWL_KEY (a crawler ingest key).
 */
interface Environment {
  EVUMI_API_HOST: string;
  EVUMI_SITE: string;
  EVUMI_CRAWL_KEY: string;
}
interface Context {
  waitUntil(task: Promise<unknown>): void;
}
// One reporter per isolate. Records still buffered when Cloudflare retires an isolate are lost:
// metering is best effort and a missed batch is never retried by Evumi.
let reporter: CrawlReporter | undefined;
let lastFlush = Date.now();

export default {
  async fetch(request: Request, env: Environment, ctx: Context): Promise<Response> {
    const response = await fetch(request);
    const userAgent = request.headers.get("user-agent") || "";
    if (userAgent) {
      reporter ??= createCrawlReporter({ domain: env.EVUMI_SITE, apiHost: env.EVUMI_API_HOST, apiKey: env.EVUMI_CRAWL_KEY, batchSize: 250, flushIntervalMs: 0 });
      reporter.record({
        path: new URL(request.url).pathname,
        status: response.status,
        bytes: Number(response.headers.get("content-length")) || undefined,
        userAgent,
        ip: request.headers.get("cf-connecting-ip") || undefined,
      });
      // Flush inside waitUntil so the request that fills the batch pays for it, not the visitor.
      if (reporter.pending >= 20 || (reporter.pending > 0 && Date.now() - lastFlush > 30_000)) {
        lastFlush = Date.now();
        ctx.waitUntil(reporter.flush());
      }
    }
    return response;
  },
};
