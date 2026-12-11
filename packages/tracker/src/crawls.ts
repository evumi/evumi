import { resolveEventEndpoint } from "./core.js";

export interface CrawlReporterOptions {
  /** The site's domain, as registered in Evumi. */
  domain: string;
  /** Origin or subpath prefix of your Evumi server, as for createServerTracker. */
  apiHost: string;
  /** A crawler ingest key (Account, API keys). It can write crawl records and do nothing else: keep it on your server. */
  apiKey: string;
  /** Records per request, 1 to 250. Defaults to 100. */
  batchSize?: number;
  /** Send a partial batch after this many milliseconds. 0 disables the timer; call flush() yourself. Defaults to 5000. */
  flushIntervalMs?: number;
  /** Records held while Evumi is slow or down; the oldest are dropped beyond it. Defaults to 5000. */
  maxQueue?: number;
  /** Per request timeout in milliseconds. Defaults to 5000. */
  timeoutMs?: number;
  /** Attempts per batch before it is dropped (the same batch_id each time, so a retry never double counts). Defaults to 3. */
  attempts?: number;
  /** Send only User-Agents that look like an AI crawler; Evumi classifies again and ignores everything else. Defaults to true. */
  prefilter?: boolean;
  /** Called when a batch is dropped. Never receives a record. */
  onError?: (error: Error) => void;
  fetch?: typeof globalThis.fetch;
}

export interface CrawlRecord {
  /** Epoch milliseconds, a Date or an ISO string. Defaults to now. */
  timestamp?: number | string | Date;
  /** Request path. The query string and fragment are dropped before sending. */
  path: string;
  /** HTTP status of your response. */
  status: number;
  /** Response size in bytes, if known. */
  bytes?: number;
  userAgent: string;
  /** The client address, only to let Evumi check it against the operator's published ranges. It is never stored. */
  ip?: string;
}

export interface CrawlReporter {
  /** Queue one request. Never throws and never waits for the network. */
  record(record: CrawlRecord): void;
  /** Records waiting to be sent. */
  readonly pending: number;
  /** Send everything queued now. Resolves when the attempts are over; never rejects. */
  flush(): Promise<void>;
  /** Flush and stop the timer. */
  close(): Promise<void>;
}

// Tokens of the curated AI crawler list. It only spares your network the human requests.
const LIKELY_AI = /GPTBot|ChatGPT-User|OAI-SearchBot|Claude|anthropic-ai|Perplexity|Google-Extended|Applebot-Extended|Meta-External|DeepSeek|MistralAI|DuckAssistBot|Bytespider|CCBot|Amazonbot|cohere|AI2Bot|Diffbot|Timpibot|PetalBot|PanguBot|YouBot|Kangaroo|iaskspider|omgili/i;
/** True when the User-Agent might be an AI crawler. Evumi, not this function, decides. */
export const looksLikeAiCrawler = (userAgent: string) => userAgent.length <= 1024 && LIKELY_AI.test(userAgent);

function sanitizePath(raw: string): string | null {
  let path = raw;
  if (!path.startsWith("/")) {
    try { path = new URL(path).pathname; } catch { return null; }
  }
  path = path.split(/[?#]/, 1)[0]!;
  return path.startsWith("/") ? path : null;
}

function retryAfterMs(header: string | null): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  const seconds = Number(trimmed);
  if (trimmed && Number.isFinite(seconds) && seconds >= 0) return Math.min(60_000, Math.round(seconds * 1000));
  const at = Date.parse(trimmed);
  if (!Number.isNaN(at)) return Math.min(60_000, Math.max(0, at - Date.now()));
  return null;
}

/**
 * Batches your server's request records to POST /api/v1/crawls. Works in Node, Bun and edge
 * runtimes with standard fetch. Retries reuse one batch_id, which Evumi treats as idempotent.
 */
export function createCrawlReporter(options: CrawlReporterOptions): CrawlReporter {
  const domain = options.domain.trim();
  if (!domain || /[\s/,@?#]/.test(domain)) throw new Error("A single site domain is required");
  if (!options.apiKey || /[\r\n\x00\s]/.test(options.apiKey)) throw new Error("A crawler ingest key is required");
  const { hostOrigin, basePath } = resolveEventEndpoint(options.apiHost);
  const url = new URL(`${basePath}/api/v1/crawls`, hostOrigin).href;
  const batchSize = Math.min(250, Math.max(1, Math.floor(options.batchSize ?? 100)));
  const maxQueue = Math.max(batchSize, Math.floor(options.maxQueue ?? 5000));
  const timeoutMs = options.timeoutMs ?? 5000;
  const attempts = Math.max(1, Math.floor(options.attempts ?? 3));
  const prefilter = options.prefilter ?? true;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") throw new Error("Fetch API is unavailable; pass a custom fetch implementation");
  const queue: Record<string, unknown>[] = [];
  let active: Promise<void> | null = null;
  const report = (message: string) => { try { options.onError?.(new Error(message)); } catch { /* the callback must not break serving */ } };

  async function deliver(records: Record<string, unknown>[]) {
    const body = JSON.stringify({ batch_id: `${Date.now().toString(36)}-${crypto.randomUUID()}`, site_id: domain, records });
    for (let attempt = 1; attempt <= attempts; attempt++) {
      let waitMs: number | null = null;
      try {
        const response = await fetchImpl(url, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${options.apiKey}` },
          body,
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (response.ok) return;
        // A 4xx other than rate limiting will not improve on retry.
        if (response.status < 500 && response.status !== 429) return report(`Evumi rejected a crawl batch (HTTP ${response.status})`);
        if (response.status === 429 || response.status === 503) waitMs = retryAfterMs(response.headers.get("retry-after"));
      } catch { /* network failure or timeout: retry */ }
      if (attempt < attempts) await new Promise((resolve) => setTimeout(resolve, waitMs ?? 250 * 2 ** attempt));
    }
    report("A crawl batch was dropped after repeated failures");
  }
  function flush(): Promise<void> {
    if (active) return active;
    active = (async () => {
      try {
        while (queue.length) await deliver(queue.splice(0, batchSize));
      } finally {
        active = null;
      }
    })();
    return active;
  }
  const interval = options.flushIntervalMs ?? 5000;
  const timer = interval > 0 ? setInterval(() => { if (queue.length) void flush(); }, interval) : undefined;
  (timer as { unref?: () => void } | undefined)?.unref?.();
  return {
    get pending() { return queue.length; },
    record(record) {
      try {
        const userAgent = record.userAgent?.trim();
        if (!userAgent || (prefilter && !looksLikeAiCrawler(userAgent))) return;
        const path = typeof record.path === "string" ? sanitizePath(record.path) : null;
        if (!path) return;
        const at = record.timestamp instanceof Date ? record.timestamp.getTime() : record.timestamp ?? Date.now();
        queue.push({ timestamp: at, path, status: record.status, user_agent: userAgent, ...(record.bytes !== undefined ? { bytes: record.bytes } : {}), ...(record.ip ? { ip: record.ip } : {}) });
        if (queue.length > maxQueue) queue.splice(0, queue.length - maxQueue);
        if (queue.length >= batchSize) void flush();
      } catch { /* metering must never break the response */ }
    },
    flush,
    async close() {
      if (timer) clearInterval(timer);
      await flush();
    },
  };
}
