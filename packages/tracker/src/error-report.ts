import { ERROR_LIMITS, ERROR_NOISE_FINGERPRINT, ERROR_NOISE_ORIGINS, ERROR_EVENT_NAME, type ErrorOrigin, type ErrorSource } from "./errors-contract.js";
import type { EventOptions, Properties, TrackResult } from "./core.js";

// Platform-neutral core of error capture. It uses no DOM, URL, TextEncoder or crypto globals
// (older React Native runtimes lack them): everything is string work, so the browser and the
// React Native tracker share it.

export interface ErrorFrame { fn: string; path: string; line: number; col: number; origin: ErrorOrigin }

export interface ErrorCaptureOptions {
  /** Your release or version, e.g. 2.3.1. Reports can filter by it. Defaults to nothing (the mobile tracker uses appVersion). */
  release?: string;
  /** Page-load budget: at most this many errors are sent per page load (app launch). Defaults to 10. */
  maxPerPage?: number;
  /** The same error is sent once per interval, in milliseconds. Defaults to 60000; 0 sends every occurrence. */
  dedupeWindowMs?: number;
  /** Share of errors to keep, from 0 to 1. Defaults to 1. */
  sampleRate?: number;
  /** Extra origins whose scripts are yours (a static or CDN host), e.g. https://static.example.com. */
  ownOrigins?: readonly string[];
  /** Errors whose message contains a string or matches a pattern are never reported. */
  ignoreErrors?: readonly (string | RegExp)[];
  /** A consent switch: errors are dropped while this is false or returns false. */
  enabled?: boolean | (() => boolean);
  /** Randomness for sampling; tests inject it. */
  random?: () => number;
  /** Clock for the dedupe interval; tests inject it. */
  now?: () => number;
}
export interface CaptureExceptionOptions {
  /** Extra properties on the event. They never replace the error fields. Keep them non-personal. */
  props?: Properties;
  source?: ErrorSource;
}
export interface ErrorEnvironment {
  /** Page URL without query, used to recognise inline scripts. */
  documentUrl?: string;
  /** Origins that are the site's own, e.g. location.origin. */
  ownOrigins?: readonly string[];
}

const utf8Bytes = (text: string) => {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) { bytes += 4; i++; }
    else bytes += 3;
  }
  return bytes;
};
/** The longest prefix of at most `limit` characters that is also at most `bytes` UTF-8 bytes, without splitting a surrogate pair. */
function clip(text: string, chars: number, bytes = chars * 4): string {
  let out = text.length > chars ? text.slice(0, chars) : text;
  if (out.length < text.length && /[\ud800-\udbff]$/.test(out)) out = out.slice(0, -1);
  while (utf8Bytes(out) > bytes) out = out.slice(0, -1);
  return out;
}

// ---- Scrubbing -------------------------------------------------------------------------------

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;
const URL_WITH_QUERY = /\b([a-z][a-z0-9+.-]*:\/\/[^\s"'<>?#)\]}]*)[?#][^\s"'<>)\]}]*/gi;
const JWT = /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g;
const BEARER = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const SECRET_PAIR = /\b((?:access|refresh|id|api|auth|session|csrf|xsrf)?[_-]?(?:token|secret|password|passwd|pwd|apikey|api[_-]key|authorization|signature|sig|key)\b["']?\s*[:=]\s*["']?)[^\s"'&,;)]+/gi;
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const LONG_TOKEN = /\b(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{24,}\b/g;
const LONG_HEX = /\b[0-9a-f]{16,}\b/gi;
const LONG_DIGITS = /\b\d{6,}\b/g;

/**
 * Removes what must not leave the browser from free text: query strings and fragments of any
 * URL, email addresses, bearer and JWT tokens, values of token/password/key pairs, UUIDs, long
 * opaque tokens and digit runs of six or more (card, phone and account numbers).
 */
export function scrubText(text: string): string {
  return text
    .replace(URL_WITH_QUERY, "$1")
    .replace(EMAIL, "[email]")
    .replace(JWT, "[token]")
    .replace(BEARER, "$1 [token]")
    .replace(SECRET_PAIR, "$1[redacted]")
    .replace(UUID, "[id]")
    .replace(LONG_HEX, "[token]")
    .replace(LONG_TOKEN, "[token]")
    .replace(LONG_DIGITS, "[num]");
}

/**
 * The message as a grouping key: what varies between occurrences of one bug (numbers, ids,
 * quoted values, URLs) collapses, so "Cannot read properties of undefined (reading 'x')" for two
 * different ids is one issue. Works on the scrubbed text.
 */
export function normalizeMessage(message: string): string {
  return scrubText(message)
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi, "URL")
    .replace(/"[^"\n]*"|'[^'\n]*'|`[^`\n]*`/g, "S")
    .replace(/\[(?:email|token|id|num|redacted)\]/g, "N")
    .replace(/\b0x[0-9a-f]+\b/gi, "N")
    .replace(/\b\d+(?:\.\d+)?\b/g, "N")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

// ---- Stack parsing ---------------------------------------------------------------------------

const EXTENSION_URL = /^(?:chrome-extension|moz-extension|safari-extension|safari-web-extension|webkit-masked-url|ms-browser-extension|extension):/i;
/** `path:line:col` at the end of a frame location. */
const LOCATION = /^(.*?):(\d+)(?::(\d+))?$/;

/** Path of a script URL without origin, query or fragment; build hashes in file names collapse so a deploy keeps the fingerprint. */
export function scriptPath(url: string): string {
  let rest = url.replace(/[?#].*$/, "");
  rest = rest.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, "");
  rest = rest.replace(/^(?:blob|data|file):/i, "");
  rest = rest.replace(/[.-][0-9a-f]{8,}(?=\.|$|\/)/gi, ".[hash]");
  // Bundler names such as index-DX3kLm_p.js.
  rest = rest.replace(/[.-](?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{8,}(?=\.c?m?js$)/g, ".[hash]");
  return rest || "/";
}
const originOfUrl = (url: string) => /^([a-z][a-z0-9+.-]*:\/\/[^/]*)/i.exec(url)?.[1]?.toLowerCase() ?? "";

function functionName(raw: string): string {
  let name = raw.trim();
  name = name.replace(/\[as [^\]]*\]/g, "").replace(/^(?:async\*?|new)\s*/i, "").replace(/@$/, "").trim();
  // Firefox: "foo/bar/<" and "Foo.prototype.baz"; Chrome: "Object.foo", "Module.default". Keep the last segment.
  name = name.replace(/\/?<$/, "").replace(/\(anonymous function\)|<anonymous>|anonymous/gi, "");
  const last = name.split(/[./]/).filter(Boolean).pop() ?? "";
  return last === "global code" || last === "eval code" ? "" : clip(last.replace(/[^\w$<>@ -]/g, ""), ERROR_LIMITS.frameFunctionChars);
}
function classify(url: string, env: ErrorEnvironment): ErrorOrigin {
  if (EXTENSION_URL.test(url)) return "extension";
  const origin = originOfUrl(url);
  if (!origin) return /^(?:<anonymous>|eval|native|\[native code\]|)$/i.test(url) ? "unknown" : "own";
  if (env.documentUrl && url.replace(/[?#].*$/, "") === env.documentUrl) return "inline";
  return env.ownOrigins?.some(own => own.toLowerCase() === origin) ? "own" : "third-party";
}

/** Parses one stack line in the V8 ("at fn (url:1:2)"), Firefox/Safari ("fn@url:1:2") and Hermes ("at fn (address at bundle:1:2)") formats. */
export function parseFrame(line: string, env: ErrorEnvironment = {}): ErrorFrame | null {
  const text = line.trim();
  let fn = "", location = "";
  if (/^at\s/.test(text)) {
    const body = text.slice(3).trim(), paren = /^(.*?)\s*\((.*)\)$/.exec(body);
    if (paren) { fn = paren[1]!; location = paren[2]!; } else location = body;
  } else {
    // The first "@": a path such as /node_modules/@scope/pkg.js may contain another.
    const at = text.indexOf("@");
    // Safari prints an anonymous function as the bare location.
    if (at < 0) location = /^[a-z][a-z0-9+.-]*:\/\/\S+:\d+(?::\d+)?$/i.test(text) ? text : "";
    else { fn = text.slice(0, at); location = text.slice(at + 1); }
  }
  location = location.replace(/^address at\s+/, "");
  if (/^eval at /.test(location)) return null;
  const match = LOCATION.exec(location);
  if (!match) return null;
  const url = match[1]!;
  if (!url || /^(?:native|\[native code\]|<anonymous>)$/i.test(url)) return null;
  return { fn: functionName(fn), path: clip(scriptPath(url), ERROR_LIMITS.framePathChars), line: Number(match[2]), col: Number(match[3] ?? 0), origin: classify(url, env) };
}

/** Frames of a stack string, innermost first; lines that are not frames (the message header, "[native code]") are skipped. */
export function parseStack(stack: string | undefined, env: ErrorEnvironment = {}): ErrorFrame[] {
  if (!stack) return [];
  const frames: ErrorFrame[] = [];
  for (const line of stack.split("\n")) {
    if (frames.length >= 50) break;
    const frame = parseFrame(line, env);
    if (frame) frames.push(frame);
  }
  return frames;
}

// ---- Fingerprint -----------------------------------------------------------------------------

/** Two independent 32-bit FNV-1a hashes, 16 hex characters. Not cryptographic: it only has to separate bugs. */
export function hash64(text: string): string {
  let a = 0x811c9dc5, b = 0x01000193 ^ 0xdeadbeef;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    a = Math.imul(a ^ code, 0x01000193) >>> 0;
    b = Math.imul(b ^ code, 0x85ebca6b) >>> 0;
    b = (b ^ (b >>> 13)) >>> 0;
  }
  const hex = (n: number) => n.toString(16).padStart(8, "0");
  return hex(a) + hex(b);
}
const FINGERPRINT_FRAMES = 3;
/**
 * type + normalized message + the top three frames as function, path and line:col. The same
 * bug gives the same fingerprint across Chrome, Firefox and Safari stack formats, across visitors
 * and across builds that keep file names and positions.
 */
export function fingerprint(type: string, message: string, frames: readonly ErrorFrame[]): string {
  const top = frames.slice(0, FINGERPRINT_FRAMES).map(f => `${f.fn}|${f.path}|${f.line}:${f.col}`).join("\n");
  return hash64(`${type.toLowerCase()}\n${normalizeMessage(message)}\n${top}`);
}

// ---- Event -----------------------------------------------------------------------------------

export interface ErrorReport {
  /** Noise (browser extensions, cross-origin "Script error.") is counted, never listed as an issue. */
  noise: boolean;
  origin: ErrorOrigin;
  fingerprint: string;
  type: string;
  message: string;
  frames: ErrorFrame[];
}
const OPAQUE_MESSAGE = /^script error\.?$/i;

/** What the global error handler hands over, or the fields of any error-like value. */
export interface RawError { name?: string; message?: string; stack?: string; source?: string; line?: number; col?: number }

/** Reads an arbitrary thrown value; strings, plain objects and nullish values are accepted, nothing throws. */
export function readError(value: unknown): RawError {
  try {
    if (value instanceof Error || (value && typeof value === "object" && ("message" in value || "stack" in value))) {
      const e = value as { name?: unknown; message?: unknown; stack?: unknown };
      return { name: typeof e.name === "string" ? e.name : undefined, message: typeof e.message === "string" ? e.message : String(e.message ?? ""), stack: typeof e.stack === "string" ? e.stack : undefined };
    }
    if (typeof value === "string") return { message: value };
    if (value && typeof value === "object") return { message: JSON.stringify(value) };
    return { message: value === undefined || value === null ? "" : String(value) };
  } catch { return { message: "" }; }
}

/** Builds the report from a raw error: scrubbed text, frames without extension code, origin class and fingerprint. */
export function buildReport(raw: RawError, env: ErrorEnvironment = {}): ErrorReport {
  let frames = parseStack(raw.stack, env);
  if (!frames.length && raw.source) {
    const frame = parseFrame(`@${raw.source}:${raw.line ?? 0}:${raw.col ?? 0}`, env);
    if (frame) frames = [frame];
  }
  const type = clip(scrubText((raw.name || "Error").replace(/[^\w$.:-]/g, "") || "Error"), ERROR_LIMITS.typeChars);
  const message = clip(scrubText(raw.message ?? "").replace(/\s+/g, " ").trim(), ERROR_LIMITS.messageChars);
  const topExtension = frames[0]?.origin === "extension";
  const kept = frames.filter(f => f.origin !== "extension");
  const text = (raw.message ?? "").trim();
  // Cross-origin "Script error." has no frames and no source; ResizeObserver loop notices are the browser's own.
  const opaque = (!frames.length && !raw.source && OPAQUE_MESSAGE.test(text)) || /^resizeobserver loop/i.test(text);
  const origin: ErrorOrigin = topExtension ? "extension" : opaque ? "opaque" : kept[0]?.origin ?? "unknown";
  const noise = (ERROR_NOISE_ORIGINS as readonly string[]).includes(origin);
  return { noise, origin, type, message, frames: kept, fingerprint: noise ? ERROR_NOISE_FINGERPRINT : fingerprint(type, message, kept) };
}

/** The stack property: top frames as `function path:line:col`, one per line, within the byte budget. */
export function stackProperty(frames: readonly ErrorFrame[]): string {
  const lines: string[] = [];
  let bytes = 0;
  for (const f of frames.slice(0, ERROR_LIMITS.frames)) {
    const line = `${f.fn || "?"} ${f.path}:${f.line}:${f.col}`;
    bytes += utf8Bytes(line) + 1;
    if (bytes > ERROR_LIMITS.stackBytes) break;
    lines.push(line);
  }
  return lines.join("\n");
}

/** The event properties for a report; a noise report carries only its class. */
export function reportProps(report: ErrorReport, source: ErrorSource, release: string | undefined, extra?: Properties): Properties {
  const props: Properties = {};
  if (extra) for (const [key, value] of Object.entries(extra)) if (typeof key === "string" && key) props[key] = typeof value === "string" ? clip(scrubText(value), 500, 1500) : value;
  props.fingerprint = report.fingerprint;
  props.origin = report.origin;
  props.source = source;
  if (!report.noise) {
    props.type = report.type;
    if (report.message) props.message = report.message;
    const stack = stackProperty(report.frames);
    if (stack) props.stack = stack;
  }
  const version = release?.trim();
  if (version) props.release = clip(scrubText(version), ERROR_LIMITS.releaseChars);
  return props;
}

// ---- Limits ----------------------------------------------------------------------------------

type Send = (name: string, options: EventOptions) => Promise<TrackResult>;
export interface ErrorReporter {
  capture(value: unknown, options?: CaptureExceptionOptions): Promise<TrackResult>;
  /** Report from raw fields, as the global error handler supplies them. */
  captureRaw(raw: RawError, options?: CaptureExceptionOptions): Promise<TrackResult>;
}
const skipped = (): Promise<TrackResult> => Promise.resolve({ status: "skipped" });
/** Never more than the per-page budget, one send per fingerprint per interval, optional sampling; noise is sent once per class per page. */
export function createErrorReporter(send: Send, options: ErrorCaptureOptions = {}, environment: () => ErrorEnvironment = () => ({})): ErrorReporter {
  const max = Math.max(0, Math.floor(options.maxPerPage ?? ERROR_LIMITS.maxPerPage));
  const windowMs = Math.max(0, options.dedupeWindowMs ?? ERROR_LIMITS.dedupeWindowMs);
  const rate = Math.min(1, Math.max(0, options.sampleRate ?? 1));
  const random = options.random ?? Math.random, now = options.now ?? Date.now;
  const seen = new Map<string, number>();
  const noiseSent = new Set<string>();
  let sent = 0;
  const allowed = () => typeof options.enabled === "function" ? (() => { try { return options.enabled(); } catch { return false; } })() : options.enabled !== false;
  const ignored = (message: string) => !!options.ignoreErrors?.some(rule => typeof rule === "string" ? message.includes(rule) : (rule.lastIndex = 0, rule.test(message)));
  function captureRaw(raw: RawError, capture: CaptureExceptionOptions = {}): Promise<TrackResult> {
    try {
      if (!allowed()) return skipped();
      const env = environment();
      const report = buildReport(raw, { ...env, ownOrigins: [...(env.ownOrigins ?? []), ...(options.ownOrigins ?? [])].map(o => o.toLowerCase().replace(/\/+$/, "")) });
      if (ignored(raw.message ?? "")) return skipped();
      if (rate < 1 && random() >= rate) return skipped();
      if (report.noise) {
        if (noiseSent.has(report.origin)) return skipped();
        noiseSent.add(report.origin);
      } else {
        if (sent >= max) return skipped();
        const at = now(), last = seen.get(report.fingerprint);
        if (last !== undefined && at - last < windowMs) return skipped();
        seen.set(report.fingerprint, at);
        // Bounded memory under a flood of distinct errors.
        if (seen.size > 200) seen.delete(seen.keys().next().value!);
        sent++;
      }
      const props = reportProps(report, capture.source ?? "manual", options.release, capture.props);
      return send(ERROR_EVENT_NAME, { props, interactive: false });
    } catch (error) {
      return Promise.resolve({ status: "error", error: error instanceof Error ? error : new Error(String(error)) });
    }
  }
  return { captureRaw, capture: (value, capture) => captureRaw(readError(value), capture) };
}
