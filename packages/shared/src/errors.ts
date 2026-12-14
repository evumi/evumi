import { HttpError, type Properties } from "./index";
// The published tracker owns the event contract; it cannot depend on this private package.
import {
  ERROR_EVENT_NAME,
  ERROR_LIMITS,
  ERROR_NOISE_FINGERPRINT,
  ERROR_NOISE_ORIGINS,
  ERROR_ORIGINS,
  ERROR_SOURCES,
  clipErrorText,
  sanitizeErrorRelease,
  scrubErrorText,
  utf8ByteLength,
  type ErrorOrigin,
  type ErrorSource,
} from "../../tracker/src/errors-contract";

export {
  ERROR_EVENT_NAME,
  ERROR_LIMITS,
  ERROR_NOISE_FINGERPRINT,
  ERROR_NOISE_ORIGINS,
  ERROR_ORIGINS,
  ERROR_SOURCES,
  clipErrorText,
  sanitizeErrorRelease,
  scrubErrorText,
  type ErrorOrigin,
  type ErrorSource,
};

/** Origins an issue can have: noise (extensions, opaque cross-origin errors) is counted, never listed. */
export const errorIssueOrigins = ERROR_ORIGINS.filter((origin) => !ERROR_NOISE_ORIGINS.includes(origin)) as readonly ErrorOrigin[];
export const errorSorts = ["occurrences", "visitors", "lastSeen", "firstSeen"] as const;
export type ErrorSort = (typeof errorSorts)[number];
/** The trend of an issue and of the whole report: this many equal slices of the selected range. */
export const ERROR_TREND_BUCKETS = 24;
/** Breakdown rows per dimension in an issue's detail, and recent occurrences listed. */
export const ERROR_DETAIL_ROWS = 10;
export const ERROR_RECENT_ROWS = 20;
export const errorBreakdownDimensions = ["page", "browser", "os", "device", "release"] as const;
export type ErrorBreakdownDimension = (typeof errorBreakdownDimensions)[number];
export const ERROR_FINGERPRINT = /^[0-9a-f]{16}$/;

export type ErrorIssue = {
  fingerprint: string;
  type: string;
  /** The latest occurrence's message, scrubbed by the tracker. */
  message: string;
  origin: ErrorOrigin;
  /** The latest occurrence's release, "" when none was set. */
  release: string;
  /** The latest occurrence's capture source (window, promise, boundary, manual, native). */
  source?: string;
  /** The latest occurrence's page pathname. */
  pathname?: string;
  /** Top stack frame of the latest occurrence ("function path:line:col"), if reported. */
  culprit?: string;
  occurrences: number;
  /** Distinct visitors; with cookieless identity this is daily, like every visitor count. */
  visitors: number;
  /** First and last occurrence inside the selected range, epoch milliseconds. */
  firstSeen: number;
  lastSeen: number;
  /** ERROR_TREND_BUCKETS counts over equal slices of the range. */
  trend: number[];
};
export type ErrorsListOptions = {
  sort: ErrorSort;
  direction: "asc" | "desc";
  limit: number;
  offset: number;
  search: string;
  /** "" for any release. */
  release: string;
  /** "" for any origin class. */
  origin: "" | ErrorOrigin;
};
export type ErrorsReport = {
  trendBuckets: number;
  summary: {
    occurrences: number;
    visitors: number;
    issues: number;
    /** Page loads that hit filtered noise, by class; never part of the issue numbers. */
    noise: { extension: number; opaque: number };
    trend: number[];
  };
  issues: ErrorIssue[];
  /** Issues matching the search, before pagination. */
  total: number;
  hasMore: boolean;
  /** Releases seen in the range (before the release filter), most frequent first. */
  releases: string[];
};
export type ErrorBreakdownRow = { name: string; occurrences: number; visitors: number };
export type ErrorOccurrence = {
  at: number;
  sessionId: string;
  pathname: string;
  browser: string;
  os: string;
  device: string;
  release: string;
  source: string;
  message: string;
  /** Stack frames of this occurrence, innermost first ("function path:line:col"). */
  frames?: string[];
};
export type ErrorIssueDetail = {
  trendBuckets: number;
  issue: ErrorIssue | null;
  /** Frames of the latest occurrence, innermost first: "function path:line:col". */
  frames: string[];
  breakdowns: Record<ErrorBreakdownDimension, ErrorBreakdownRow[]>;
  recent: ErrorOccurrence[];
};

const text = (value: unknown, max: number, name: string) => {
  if (typeof value !== "string" || value.length > max) throw new HttpError(400, `Invalid errors ${name}`);
  return value;
};

/** Issue list options with their defaults: the most frequent first, 25 rows. */
export function validErrorsOptions(input: Record<string, unknown>): ErrorsListOptions {
  const { sort = "occurrences", direction = "desc", limit = 25, offset = 0, search = "", release = "", origin = "" } = input;
  if (!(errorSorts as readonly unknown[]).includes(sort) || (direction !== "asc" && direction !== "desc"))
    throw new HttpError(400, "Invalid errors sort");
  if (!Number.isSafeInteger(limit) || (limit as number) < 1 || (limit as number) > 100 ||
      !Number.isSafeInteger(offset) || (offset as number) < 0 || (offset as number) > 100000)
    throw new HttpError(400, "Invalid report search, offset or limit");
  if (origin !== "" && !(errorIssueOrigins as readonly unknown[]).includes(origin)) throw new HttpError(400, "Invalid errors origin");
  return {
    sort: sort as ErrorSort, direction, limit: limit as number, offset: offset as number,
    search: text(search, 200, "search"), release: text(release, ERROR_LIMITS.releaseChars * 4, "release"), origin: origin as ErrorsListOptions["origin"],
  };
}

export function validErrorFingerprint(value: unknown): string {
  if (typeof value !== "string" || !ERROR_FINGERPRINT.test(value) || value === ERROR_NOISE_FINGERPRINT) throw new HttpError(400, "Invalid error fingerprint");
  return value;
}

const RESERVED_ERROR_KEYS = new Set(["fingerprint", "origin", "source", "type", "message", "stack", "release"]);

/**
 * Enforces server-side bounds and PII scrubbing on incoming "JavaScript Error" event properties,
 * so direct POST /api/event traffic cannot bypass client-side caps or scrubbers.
 */
export function sanitizeErrorProps(raw: Properties): Properties {
  const out: Properties = Object.create(null);
  const rawOrigin = typeof raw.origin === "string" ? raw.origin.trim() : "";
  const origin: ErrorOrigin = (ERROR_ORIGINS as readonly string[]).includes(rawOrigin) ? (rawOrigin as ErrorOrigin) : "unknown";
  const rawSource = typeof raw.source === "string" ? raw.source.trim() : "";
  const source: ErrorSource = (ERROR_SOURCES as readonly string[]).includes(rawSource) ? (rawSource as ErrorSource) : "manual";
  const rawFp = typeof raw.fingerprint === "string" ? raw.fingerprint.trim() : "";
  const noise = (ERROR_NOISE_ORIGINS as readonly string[]).includes(origin) || rawFp === ERROR_NOISE_FINGERPRINT;

  if (noise) {
    out.fingerprint = ERROR_NOISE_FINGERPRINT;
    out.origin = (ERROR_NOISE_ORIGINS as readonly string[]).includes(origin) ? origin : "opaque";
  } else {
    if (ERROR_FINGERPRINT.test(rawFp)) out.fingerprint = rawFp;
    out.origin = origin;
  }
  out.source = source;

  if (!noise) {
    if (typeof raw.type === "string" && raw.type.trim()) {
      const cleanedType = clipErrorText(scrubErrorText(raw.type).replace(/[^\w$.:-]/g, "") || "Error", ERROR_LIMITS.typeChars);
      out.type = cleanedType;
    }
    if (typeof raw.message === "string" && raw.message.trim()) {
      const cleanedMsg = clipErrorText(scrubErrorText(raw.message).replace(/\s+/g, " ").trim(), ERROR_LIMITS.messageChars);
      if (cleanedMsg) out.message = cleanedMsg;
    }
    if (typeof raw.stack === "string" && raw.stack.trim()) {
      const lines: string[] = [];
      let bytes = 0;
      const maxLineChars = ERROR_LIMITS.frameFunctionChars + ERROR_LIMITS.framePathChars + 24;
      for (const line of raw.stack.split(/\r?\n/)) {
        const cleaned = clipErrorText(scrubErrorText(line).replace(/\s+/g, " ").trim(), maxLineChars);
        if (!cleaned) continue;
        const lineBytes = utf8ByteLength(cleaned) + (lines.length ? 1 : 0);
        if (bytes + lineBytes > ERROR_LIMITS.stackBytes) break;
        bytes += lineBytes;
        lines.push(cleaned);
        if (lines.length >= ERROR_LIMITS.frames) break;
      }
      if (lines.length) out.stack = lines.join("\n");
    }
  }

  if (typeof raw.release === "string") {
    const cleanedRelease = sanitizeErrorRelease(raw.release);
    if (cleanedRelease) out.release = cleanedRelease;
  }

  for (const [key, value] of Object.entries(raw)) {
    if (RESERVED_ERROR_KEYS.has(key)) continue;
    const cleaned = clipErrorText(scrubErrorText(value), 500, 1500).trim();
    if (cleaned) out[key] = cleaned;
  }
  return out;
}
