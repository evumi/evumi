import { HttpError } from "@evumi/shared";

export class RateLimitError extends HttpError {
  constructor(public retryAfter: number) {
    super(429, "Rate limit exceeded");
  }
}

export class InvalidField extends HttpError {
  constructor(public field: string, message: string) {
    super(400, message);
  }
}

// The global error handler runs after any local onError, so SDK routes are mapped here.
export function isSdkPath(path: string) {
  return path === "/api/sdk/v1" || path.startsWith("/api/sdk/v1/");
}

const knownStatuses: Record<number, [number, string]> = {
  400: [400, "invalid"],
  401: [401, "unauthorized"],
  403: [403, "forbidden"],
  404: [404, "not_found"],
  409: [409, "conflict"],
  422: [400, "invalid"],
  503: [503, "unavailable"],
};

export function sdkFailure(error: unknown, code: unknown): {
  status: number;
  body: { code: string; message: string; field?: string };
  retryAfter?: number;
} {
  if (error instanceof RateLimitError)
    return { status: 429, body: { code: "rate_limited", message: error.message }, retryAfter: error.retryAfter };
  if (error instanceof InvalidField)
    return { status: 400, body: { code: "invalid", message: error.message, field: error.field } };
  if (error instanceof HttpError) {
    const known = knownStatuses[error.status];
    if (known) return { status: known[0], body: { code: known[1], message: error.message } };
  } else if (code === "NOT_FOUND") return { status: 404, body: { code: "not_found", message: "Route not found" } };
  else if (code === "PARSE" || code === "VALIDATION") return { status: 400, body: { code: "invalid", message: "Invalid request" } };
  return { status: 500, body: { code: "internal", message: "Request could not be completed" } };
}
