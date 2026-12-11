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

function safeProp(obj: unknown, key: "name" | "message" | "stack"): string | undefined {
  try {
    const value = (obj as Record<string, unknown>)[key];
    return typeof value === "string" ? value : undefined;
  } catch { return undefined; }
}
function safeString(value: unknown): string {
  if (typeof value === "string") return value;
  if (value == null) return "";
  try {
    const json = JSON.stringify(value);
    if (typeof json === "string") return json;
  } catch { /* Fall back to String(). */ }
  try { return String(value); } catch { return ""; }
}

function fromWindowEvent(event: ErrorEventLike): RawError {
  try {
    const error = event.error;
    const isObj = Boolean(error && typeof error === "object");
    const eventMessage = typeof event.message === "string" && event.message ? event.message : "";
    return {
      name: isObj ? safeProp(error, "name") : undefined,
      message: eventMessage || (isObj ? safeProp(error, "message") ?? "" : ""),
      stack: isObj ? safeProp(error, "stack") : undefined,
      source: typeof event.filename === "string" && event.filename ? event.filename : undefined,
      line: typeof event.lineno === "number" ? event.lineno : undefined,
      col: typeof event.colno === "number" ? event.colno : undefined,
    };
  } catch {
    return { message: "" };
  }
}
function fromRejection(event: RejectionLike): RawError {
  try {
    const reason = event.reason;
    if (reason && typeof reason === "object") {
      const message = safeProp(reason, "message"), stack = safeProp(reason, "stack");
      if (message !== undefined || stack !== undefined)
        return { name: safeProp(reason, "name"), message: message ?? "", stack };
    }
    return { name: "UnhandledRejection", message: safeString(reason) };
  } catch {
    return { name: "UnhandledRejection", message: "" };
  }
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
  let handling = false;
  const report = (read: () => RawError, source: "window" | "promise") => {
    if (handling) return;
    handling = true;
    try {
      void Promise.resolve(reporter.captureRaw(read(), { source })).catch(() => {});
    } catch { /* Error reporting must never throw or recurse. */ }
    finally { handling = false; }
  };
  const onError = (event: Event) => report(() => fromWindowEvent(event as unknown as ErrorEventLike), "window");
  const onRejection = (event: Event) => report(() => fromRejection(event as unknown as RejectionLike), "promise");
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
