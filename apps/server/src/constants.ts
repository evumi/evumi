export const API_PREFIX = "/api";

/**
 * Extract normalized URL pathname without allocating a WHATWG URL object on normal HTTP requests.
 * Falls back to `new URL(...)` whenever dot-segments, encoded dots, backslashes, or non-standard
 * URL forms appear so security/CORS path checks remain identical to `new URL(url).pathname`.
 */
export function fastPathname(url: string): string {
  let authorityStart: number;
  if (url.startsWith("http://")) authorityStart = 7;
  else if (url.startsWith("https://")) authorityStart = 8;
  else if (url.startsWith("/") && !url.startsWith("//")) {
    let end = url.length;
    const q = url.indexOf("?");
    if (q >= 0 && q < end) end = q;
    const h = url.indexOf("#");
    if (h >= 0 && h < end) end = h;
    const slice = url.slice(0, end);
    if (
      slice.includes("/.") ||
      slice.includes("\\") ||
      slice.includes("%2e") ||
      slice.includes("%2E")
    ) {
      try {
        return new URL(url, "http://localhost").pathname;
      } catch {
        return slice || "/";
      }
    }
    return slice || "/";
  } else {
    try {
      return new URL(url, "http://localhost").pathname;
    } catch {
      return "/";
    }
  }
  const len = url.length;
  let slash = -1;
  for (let i = authorityStart; i < len; i++) {
    const ch = url.charCodeAt(i);
    if (ch === 47 /* '/' */) {
      slash = i;
      break;
    }
    if (ch === 63 /* '?' */ || ch === 35 /* '#' */) return "/";
    if (ch === 92 /* '\\' */) {
      try {
        return new URL(url).pathname;
      } catch {
        return "/";
      }
    }
  }
  if (slash < 0) return "/";
  let end = len;
  const q = url.indexOf("?", slash);
  if (q >= 0 && q < end) end = q;
  const h = url.indexOf("#", slash);
  if (h >= 0 && h < end) end = h;
  const path = url.slice(slash, end);
  if (
    path.includes("/.") ||
    path.includes("\\") ||
    path.includes("%2e") ||
    path.includes("%2E")
  ) {
    try {
      return new URL(url).pathname;
    } catch {
      return path || "/";
    }
  }
  return path || "/";
}

export const eventHeaders = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "POST, OPTIONS",
  "access-control-allow-headers": "Content-Type",
  "cache-control": "no-store",
  "access-control-expose-headers": "X-Plausible-Dropped, Retry-After",
};

export function isEventPath(path: string) {
  return path === "/api/event" || path === "/api/event/";
}

/** Public like event collection: any origin, no credentials. Issues payment attribution tokens. */
export function isPaymentAttributionPath(path: string) {
  return path === "/api/payments/attribution" || path === "/api/payments/attribution/";
}
/** Called by payment providers' servers, never by a browser. */
export function isPaymentWebhookPath(path: string) {
  return path.startsWith("/api/payments/webhook/");
}
