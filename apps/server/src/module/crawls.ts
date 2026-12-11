import { Elysia } from "elysia";
import { authenticateApiKey } from "@evumi/db";
import { HttpError } from "@evumi/shared";
import { createJsonBodyParser } from "../middleware/json-body";
import { CRAWL_MAX_BODY_BYTES, createCrawlService } from "../services/crawls";
import type { ServerServices } from "../services";

/**
 * Server-to-server crawler metering. Bearer crawler-ingest key only: a browser session grants
 * nothing, and the body is read once, bounded, by the JSON parser registered here.
 */
export function crawlsModule({ db, bots, classifier }: ServerServices) {
  const ingest = createCrawlService({ db, bots, classifier });
  return new Elysia({ name: "evumi-crawls", prefix: "/v1/crawls", aot: false })
    .onParse(createJsonBodyParser({ maxBytes: CRAWL_MAX_BODY_BYTES, invalidMessage: "Invalid JSON body" }))
    .post("", async ({ request, body, set }) => {
      set.headers["cache-control"] = "no-store";
      const access = authenticateApiKey(db, request.headers.get("authorization"), Date.now(), "crawls");
      set.headers["x-ratelimit-limit"] = "600";
      set.headers["x-ratelimit-remaining"] = String(access.remaining);
      set.headers["x-ratelimit-reset"] = String(Math.ceil(access.resetAt / 1000));
      try {
        const result = await ingest(access, body);
        set.status = 202;
        return result;
      } catch (error) {
        if (error instanceof HttpError && error.status === 503) set.headers["retry-after"] = "30";
        throw error;
      }
    });
}
