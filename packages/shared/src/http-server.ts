export const DEFAULT_SERVER_IDLE_TIMEOUT_SECONDS = 120;
export const MAX_SERVER_IDLE_TIMEOUT_SECONDS = 255;

const KEEP_ALIVE_RESET_CODES = new Set([
  "ECONNRESET",
  "EPIPE",
  "ConnectionClosed",
]);

const TRANSIENT_CONNECTION_CODES = new Set([
  "ECONNREFUSED",
  "ConnectionRefused",
  ...KEEP_ALIVE_RESET_CODES,
]);

const HOP_BY_HOP_HEADERS = [
  "connection",
  "keep-alive",
  "proxy-connection",
  "proxy-authenticate",
  "proxy-authorization",
  "transfer-encoding",
  "upgrade",
  "te",
  "trailer",
] as const;

export function validServerIdleTimeoutSeconds(
  value: unknown,
  name = "idleTimeout",
): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value > MAX_SERVER_IDLE_TIMEOUT_SECONDS
  ) {
    throw new Error(
      `${name} must be an integer between 1 and ${MAX_SERVER_IDLE_TIMEOUT_SECONDS}`,
    );
  }
  return value;
}

export function serverIdleTimeoutSeconds(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env.HTTP_IDLE_TIMEOUT_SECONDS?.trim();
  if (!raw) return DEFAULT_SERVER_IDLE_TIMEOUT_SECONDS;
  if (!/^\d+$/.test(raw)) {
    throw new Error(
      `HTTP_IDLE_TIMEOUT_SECONDS must be an integer between 1 and ${MAX_SERVER_IDLE_TIMEOUT_SECONDS}`,
    );
  }
  return validServerIdleTimeoutSeconds(
    Number(raw),
    "HTTP_IDLE_TIMEOUT_SECONDS",
  );
}

/**
 * Strip only fixed RFC 9110 hop-by-hop headers. Never honor arbitrary header names listed in an
 * untrusted `Connection` header, or callers could strip end-to-end security headers (such as
 * `Origin`, `X-Forwarded-For`, `X-Berth-Client-IP`, or `X-Evumi-Client-IP`).
 */
export function stripHopByHopHeaders(headers: Headers): Headers {
  for (const name of HOP_BY_HOP_HEADERS) headers.delete(name);
  return headers;
}

function errorCodeOf(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const direct = (error as { code?: unknown }).code;
  if (typeof direct === "string") return direct;
  const cause = (error as { cause?: unknown }).cause;
  if (cause && typeof cause === "object") {
    const causeCode = (cause as { code?: unknown }).code;
    if (typeof causeCode === "string") return causeCode;
  }
  return undefined;
}

export function isKeepAliveResetError(error: unknown): boolean {
  const code = errorCodeOf(error);
  return code !== undefined && KEEP_ALIVE_RESET_CODES.has(code);
}

export function isTransientConnectionError(error: unknown): boolean {
  const code = errorCodeOf(error);
  return code !== undefined && TRANSIENT_CONNECTION_CODES.has(code);
}

/** Preserve upstream Content-Encoding bytes instead of decompressing inside fetch() with stale headers. */
export function proxyFetchInit(init: RequestInit): RequestInit {
  return { ...init, decompress: false } as RequestInit;
}

export function proxyResponse(method: string, response: Response): Response {
  const headers = stripHopByHopHeaders(new Headers(response.headers));
  const noBody =
    method === "HEAD" ||
    response.status === 204 ||
    response.status === 205 ||
    response.status === 304;
  if (noBody && response.body) {
    void response.body.cancel().catch(() => {});
  }
  return new Response(noBody ? null : response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
