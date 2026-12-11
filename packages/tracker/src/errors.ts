import type { Tracker } from "./core.js";
import { createErrorReporter, type ErrorCaptureOptions, type ErrorEnvironment, type ErrorReporter, type RawError } from "./error-report.js";

export { ERROR_EVENT_NAME, ERROR_NOISE_ORIGINS, ERROR_ORIGINS, ERROR_SOURCES, ERROR_LIMITS } from "./errors-contract.js";
export type { ErrorOrigin, ErrorSource } from "./errors-contract.js";
export type { CaptureExceptionOptions, ErrorCaptureOptions } from "./error-report.js";
export { fingerprint, normalizeMessage, parseStack, scrubText } from "./error-report.js";

/** Page facts the classifier needs: the document URL (to spot inline scripts) and the page origin. */
export function browserEnvironment(): ErrorEnvironment {
  try {
    return { documentUrl: location.href.replace(/[?#].*$/, ""), ownOrigins: [location.origin] };
  } catch { return {}; }
}

type ErrorEventLike = { message?: string; filename?: string; lineno?: number; colno?: number; error?: unknown };
type RejectionLike = { reason?: unknown };
const registryKey = Symbol.for("evumi.errors.handlers.v1");

function fromWindowEvent(event: ErrorEventLike): RawError {
  const error = event.error as { name?: unknown; message?: unknown; stack?: unknown } | null | undefined;
  const object = error && typeof error === "object";
  return {
    name: object && typeof error.name === "string" ? error.name : undefined,
    message: typeof event.message === "string" && event.message ? event.message : object && typeof error.message === "string" ? error.message : "",
    stack: object && typeof error.stack === "string" ? error.stack : undefined,
    source: event.filename || undefined, line: event.lineno, col: event.colno,
  };
}
function fromRejection(event: RejectionLike): RawError {
  const reason = event.reason as { name?: unknown; message?: unknown; stack?: unknown } | null | undefined;
  if (reason && typeof reason === "object" && (typeof reason.message === "string" || typeof reason.stack === "string"))
    return { name: typeof reason.name === "string" ? reason.name : undefined, message: typeof reason.message === "string" ? reason.message : "", stack: typeof reason.stack === "string" ? reason.stack : undefined };
  let message = "";
  try { message = typeof reason === "string" ? reason : reason == null ? "" : JSON.stringify(reason) ?? String(reason); } catch { message = String(reason); }
  return { name: "UnhandledRejection", message };
}

/**
 * Listens for uncaught errors (`error`) and unhandled promise rejections (`unhandledrejection`)
 * on window and reports them through `reporter`. Installing again replaces the earlier
 * listeners, so Fast Refresh or a second call never reports an error twice. Returns the
 * uninstall function. A no-op during SSR.
 */
export function installErrorHandlers(reporter: ErrorReporter): () => void {
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") return () => {};
  const host = window as unknown as { [registryKey]?: () => void };
  host[registryKey]?.();
  const onError = (event: Event) => { void reporter.captureRaw(fromWindowEvent(event as unknown as ErrorEventLike), { source: "window" }); };
  const onRejection = (event: Event) => { void reporter.captureRaw(fromRejection(event as unknown as RejectionLike), { source: "promise" }); };
  window.addEventListener("error", onError);
  window.addEventListener("unhandledrejection", onRejection);
  const uninstall = () => {
    window.removeEventListener("error", onError);
    window.removeEventListener("unhandledrejection", onRejection);
    if (host[registryKey] === uninstall) delete host[registryKey];
  };
  host[registryKey] = uninstall;
  return uninstall;
}

/** The reporter a browser tracker uses: limits from the options, scripts classified against this page. */
export function createBrowserErrorReporter(tracker: Pick<Tracker, "track">, options: ErrorCaptureOptions = {}): ErrorReporter {
  return createErrorReporter((name, event) => tracker.track(name, event), options, browserEnvironment);
}

/**
 * Opt-in automatic JavaScript error capture. Sends each uncaught error and unhandled rejection
 * as one non-interactive "JavaScript Error" event: scrubbed message, fingerprint, top frames,
 * origin class and release. Never URLs with queries, DOM content or request bodies. Returns a
 * cleanup function; a safe no-op during SSR.
 */
export function captureErrors(tracker: Pick<Tracker, "track">, options: ErrorCaptureOptions = {}): () => void {
  return installErrorHandlers(createBrowserErrorReporter(tracker, options));
}
