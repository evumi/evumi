/** Error codes from report-api-v1.md and host-contract.md that the SDK acts on. */
export const knownErrorCodes = [
  "analytics_not_bound",
  "analytics_reauth_required",
  "analytics_provider_unavailable",
  "analytics_unsupported_version",
  "insufficient_scope",
  "unauthorized",
  "forbidden",
  "not_found",
  "invalid",
  "rate_limited",
  "unavailable",
  "unsupported_version",
  "request_failed",
] as const;

export type KnownErrorCode = (typeof knownErrorCodes)[number];

export class EvumiError extends Error {
  readonly code: KnownErrorCode | (string & {});

  constructor(
    code: string,
    message: string,
    readonly status: number,
    readonly field?: string,
    readonly retryAfter?: number,
  ) {
    super(message);
    this.name = "EvumiError";
    this.code = code;
  }
}

const fallbackCodes: Record<number, string> = {
  401: "unauthorized",
  403: "forbidden",
  404: "not_found",
  429: "rate_limited",
  503: "unavailable",
};

export async function errorFromResponse(response: Response): Promise<EvumiError> {
  const retryAfter = Number(response.headers.get("retry-after"));
  const body = await response.json().catch(() => null);
  const error = body && typeof body === "object" && "error" in body ? (body as { error: unknown }).error : null;
  const detail = error && typeof error === "object" ? (error as Record<string, unknown>) : {};
  const code = typeof detail.code === "string" ? detail.code : (fallbackCodes[response.status] ?? "request_failed");
  const message = typeof detail.message === "string" ? detail.message : `Request failed (${response.status})`;
  const field = typeof detail.field === "string" ? detail.field : undefined;
  return new EvumiError(code, message, response.status, field, Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : undefined);
}
