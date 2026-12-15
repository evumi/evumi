import { Elysia } from "elysia";
import { ApiRateLimitError } from "@evumi/db";
import { HttpError } from "@evumi/shared";
import { eventHeaders, fastPathname, isEventPath } from "../constants";
import { isSdkPath, sdkFailure } from "../module/sdk-errors";
export function errorHandler() {
  return new Elysia({ name: "evumi-error-handler" }).onError(
    { as: "global" },
    ({ error, code, set, request }) => {
      // Elysia AOT wraps errors thrown in onParse inside ParseError({ cause }).
      const resolved =
        error instanceof HttpError
          ? error
          : error instanceof Error && error.cause instanceof HttpError
            ? error.cause
            : error;
      const pathname = fastPathname(request.url);
      if (isSdkPath(pathname)) {
        const failed = sdkFailure(resolved, code);
        set.status = failed.status;
        if (failed.retryAfter !== undefined) set.headers["retry-after"] = String(failed.retryAfter);
        return { error: failed.body };
      }
      const eventPath = isEventPath(pathname);
      if (eventPath) Object.assign(set.headers, eventHeaders);
      set.status =
        resolved instanceof HttpError
          ? resolved.status
          : code === "PARSE" || code === "VALIDATION"
            ? 400
            : code === "NOT_FOUND"
              ? 404
              : 500;
      if (resolved instanceof ApiRateLimitError)
        set.headers["retry-after"] = String(resolved.retryAfter);
      if (eventPath && set.status === 503)
        set.headers['retry-after'] = '1';
      const body = {
        error:
          resolved instanceof HttpError
            ? resolved.message
            : code === "PARSE" || code === "VALIDATION"
              ? "Invalid request"
              : code === "NOT_FOUND"
                ? "Route not found"
                : "Request could not be completed",
      };
      // A refusal the console acts on (for example two_factor_required) also names itself.
      return resolved instanceof HttpError && resolved.code !== "request_error"
        ? { ...body, code: resolved.code }
        : body;
    },
  );
}
