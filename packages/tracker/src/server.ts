import { resolveEventEndpoint, type Properties } from "./core.js";
import { paymentAttributionEndpoint, requestPaymentAttribution, type PaymentAttribution } from "./payments.js";
export { withPaymentAttribution } from "./payments.js";
export type { PaymentAttribution } from "./payments.js";
export { createCrawlReporter, looksLikeAiCrawler } from "./crawls.js";
export type { CrawlRecord, CrawlReporter, CrawlReporterOptions } from "./crawls.js";

export interface ServerTrackerOptions {
  domain: string;
  /** Origin or subpath prefix of your Evumi server, e.g. https://stats.example.com or https://myapp.com/_stats. */
  apiHost: string;
  /** Optional explicit event endpoint URL override, e.g. https://myapp.com/_collect. */
  endpoint?: string;
  /** Request timeout in milliseconds. Defaults to 5000. */
  timeoutMs?: number;
  /** Custom fetch implementation. Defaults to globalThis.fetch. */
  fetch?: typeof globalThis.fetch;
}

export interface ServerEventOptions {
  /** Absolute HTTP(S) URL or root-relative pathname (resolved against https://<domain>). */
  url: string;
  /** Visitor User-Agent header forwarded to Evumi for device/browser classification. */
  userAgent: string;
  /** Optional visitor IP address; sets X-Forwarded-For only when explicitly provided. */
  ip?: string;
  referrer?: string;
  props?: Properties;
  revenue?: { amount: number | string; currency: string };
  interactive?: boolean;
}

export type ServerTrackResult = {
  status: "sent" | "error";
  httpStatus?: number;
  error?: Error;
};

export interface ServerPaymentAttributionOptions {
  /** The visitor's User-Agent header, exactly as their browser sent it to your server. */
  userAgent: string;
  /** The visitor's IP address. Without it the token names your server, and the payment stays unattributed. */
  ip?: string;
  /** The page the visitor is on: absolute HTTP(S) URL or root-relative path. Defaults to the site root. */
  url?: string;
  /** The anonymous browser ID, on sites that use it (read it in the browser and send it along). */
  browserId?: string;
}

export interface ServerTracker {
  track(eventName: string, options: ServerEventOptions): Promise<ServerTrackResult>;
  pageview(options: ServerEventOptions): Promise<ServerTrackResult>;
  /**
   * What to pass to your payment provider when your server creates the checkout (Stripe:
   * `client_reference_id` and `metadata`), for the visitor whose request you are handling.
   * Resolves null when unavailable; never throws.
   */
  paymentAttribution(options: ServerPaymentAttributionOptions): Promise<PaymentAttribution | null>;
}

const HEADER_UNSAFE = /[\r\n\x00]/;

function normalizeEventUrl(raw: string, domain: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("A page URL is required");
  const parsed = /^\/(?!\/)/.test(trimmed)
    ? new URL(trimmed, `https://${domain}`)
    : new URL(trimmed);
  if (!/^https?:$/.test(parsed.protocol)) {
    throw new Error("Only HTTP(S) event URLs are supported");
  }
  parsed.hash = "";
  return parsed.href;
}

/**
 * Lightweight server-side Evumi tracking client for Node, Bun, Cloudflare Workers,
 * Next.js Route Handlers and Edge runtimes. Uses standard fetch with zero browser globals.
 */
export function createServerTracker(options: ServerTrackerOptions): ServerTracker {
  const domain = options.domain.trim();
  if (!domain || /[\s/,@?#]/.test(domain)) {
    throw new Error("A single site domain is required");
  }
  const { endpoint, hostOrigin, basePath } = resolveEventEndpoint(options.apiHost, options.endpoint);
  const timeoutMs = options.timeoutMs ?? 5000;
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error("timeoutMs must be a positive number");
  }

  async function send(eventName: string, eventOptions: ServerEventOptions): Promise<ServerTrackResult> {
    try {
      const name = eventName.trim();
      if (!name) throw new Error("Event name is required");
      const userAgent = eventOptions.userAgent?.trim() ?? "";
      if (!userAgent || HEADER_UNSAFE.test(userAgent)) {
        throw new Error("A valid userAgent is required");
      }
      const ip = eventOptions.ip?.trim();
      if (ip && HEADER_UNSAFE.test(ip)) {
        throw new Error("Invalid ip header value");
      }
      const url = normalizeEventUrl(eventOptions.url, domain);
      const fetchImpl = options.fetch ?? globalThis.fetch;
      if (typeof fetchImpl !== "function") {
        throw new Error("Fetch API is unavailable; pass a custom fetch implementation");
      }

      const payload: Record<string, unknown> = {
        n: name,
        u: url,
        d: domain,
      };
      if (eventOptions.referrer) payload.r = eventOptions.referrer;
      if (eventOptions.props && Object.keys(eventOptions.props).length > 0) {
        payload.p = eventOptions.props;
      }
      if (eventOptions.revenue) payload.$ = eventOptions.revenue;
      if (eventOptions.interactive !== undefined) payload.i = eventOptions.interactive;

      const headers: Record<string, string> = {
        "content-type": "application/json",
        "user-agent": userAgent,
      };
      if (ip) headers["x-forwarded-for"] = ip;

      const controller = typeof AbortController === "function" ? new AbortController() : undefined;
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller?.abort();
      }, timeoutMs);

      try {
        const response = await fetchImpl(endpoint, {
          method: "POST",
          headers,
          body: JSON.stringify(payload),
          ...(controller ? { signal: controller.signal } : {}),
        });
        try {
          await response.body?.cancel();
        } catch {
          // Ignore stream cancellation errors.
        }
        if (response.ok) {
          return { status: "sent", httpStatus: response.status };
        }
        return {
          status: "error",
          httpStatus: response.status,
          error: new Error(`Tracker request failed (${response.status})`),
        };
      } catch (cause) {
        const error = timedOut
          ? new Error("Tracker request timed out")
          : cause instanceof Error
            ? cause
            : new Error(String(cause));
        return { status: "error", error };
      } finally {
        clearTimeout(timer);
      }
    } catch (cause) {
      return {
        status: "error",
        error: cause instanceof Error ? cause : new Error(String(cause)),
      };
    }
  }

  return {
    track: (eventName, eventOptions) => send(eventName, eventOptions),
    pageview: (eventOptions) => send("pageview", eventOptions),
    async paymentAttribution(attributionOptions) {
      try {
        const userAgent = attributionOptions.userAgent?.trim() ?? "";
        const ip = attributionOptions.ip?.trim();
        if (!userAgent || HEADER_UNSAFE.test(userAgent) || (ip && HEADER_UNSAFE.test(ip))) return null;
        return await requestPaymentAttribution({
          endpoint: paymentAttributionEndpoint(hostOrigin, basePath), domain,
          url: normalizeEventUrl(attributionOptions.url || "/", domain), browserId: attributionOptions.browserId,
          headers: { "user-agent": userAgent, ...(ip ? { "x-forwarded-for": ip } : {}) },
          fetch: options.fetch, timeoutMs,
        });
      } catch {
        return null;
      }
    },
  };
}
