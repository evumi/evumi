import { Elysia } from "elysia";
import { ApiRateLimitError } from "@evumi/db";
import { HttpError } from "@evumi/shared";
import { eventHeaders, isEventPath } from "../constants";
import { isSdkPath, sdkFailure } from "../module/sdk-errors";
export function errorHandler() {
  return new Elysia({ name: "evumi-error-handler", aot: false }).onError(
    { as: "global" },
    ({ error, code, set, request }) => {
      const pathname = new URL(request.url).pathname;
      if (isSdkPath(pathname)) {
        const failed = sdkFailure(error, code);
        set.status = failed.status;
        if (failed.retryAfter !== undefined) set.headers["retry-after"] = String(failed.retryAfter);
        return { error: failed.body };
      }
      if (isEventPath(new URL(request.url).pathname))
        Object.assign(set.headers, eventHeaders);
      set.status =
        error instanceof HttpError
          ? error.status
          : code === "PARSE" || code === "VALIDATION"
            ? 400
            : code === "NOT_FOUND"
              ? 404
              : 500;
      if (error instanceof ApiRateLimitError)
        set.headers["retry-after"] = String(error.retryAfter);
      if (isEventPath(new URL(request.url).pathname) && set.status === 503)
        set.headers['retry-after'] = '1';
      const body = {
        error:
          error instanceof HttpError
            ? error.message
            : code === "PARSE" || code === "VALIDATION"
              ? "Invalid request"
              : code === "NOT_FOUND"
                ? "Route not found"
                : "Request could not be completed",
      };
      // A refusal the console acts on (for example two_factor_required) also names itself.
      return error instanceof HttpError && error.code !== "request_error"
        ? { ...body, code: error.code }
        : body;
    },
  );
}
