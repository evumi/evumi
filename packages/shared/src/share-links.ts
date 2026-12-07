import { HttpError, object, type Site } from "./index";
import { shiftStatsDate, statsDate, statsDayStart } from "./stats";

export const maxShareLinkNameLength = 80;
export const minShareLinkPasswordLength = 6;
export const maxShareLinkPasswordLength = 128;
/** Maximum active (non-revoked) share links per site. */
export const shareLinkLimit = 50;

export const shareLinkLockedPeriods = [
  "today",
  "yesterday",
  "realtime",
  "24h",
  "7d",
  "28d",
  "91d",
  "month",
  "lastmonth",
  "year",
  "12mo",
  "all",
] as const;

export type ShareLinkLockedPeriod = (typeof shareLinkLockedPeriods)[number];

export type ShareLinkLockedRange = {
  start: number;
  end: number;
  interval: "minute" | "hour" | "day" | "month";
};

function monthShift(date: string, delta: number): string {
  const [y, m, d] = date.split("-").map(Number);
  const target = new Date(Date.UTC(y!, m! - 1 + delta, 1));
  const last = new Date(
    Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0),
  ).getUTCDate();
  target.setUTCDate(Math.min(d!, last));
  return target.toISOString().slice(0, 10);
}

/**
 * Authoritative server-side [start, end) window and interval for a share link's
 * lockedPeriod preset, matching `apps/web/src/lib/report-range.ts`.
 */
export function lockedPeriodRange(
  period: ShareLinkLockedPeriod,
  timezone: string,
  now = Date.now(),
): ShareLinkLockedRange {
  const day = 86_400_000;
  const today = statsDate(now, timezone);
  const startOf = (date: string) => statsDayStart(date, timezone);
  switch (period) {
    case "realtime": {
      const end = Math.max(1, now);
      return { start: Math.max(0, end - 30 * 60_000), end, interval: "minute" };
    }
    case "24h": {
      const end = Math.max(1, now);
      return { start: Math.max(0, end - day), end, interval: "hour" };
    }
    case "today": {
      const start = startOf(today);
      return { start, end: Math.max(now, start + 1), interval: "hour" };
    }
    case "yesterday":
      return {
        start: startOf(shiftStatsDate(today, -1)),
        end: startOf(today),
        interval: "hour",
      };
    case "7d":
    case "28d":
    case "91d":
      return {
        start: startOf(shiftStatsDate(today, -parseInt(period, 10))),
        end: startOf(today),
        interval: "day",
      };
    case "month": {
      const start = startOf(today.slice(0, 8) + "01");
      return { start, end: Math.max(now, start + 1), interval: "day" };
    }
    case "lastmonth": {
      const firstOfMonth = today.slice(0, 8) + "01";
      return {
        start: startOf(monthShift(firstOfMonth, -1)),
        end: startOf(firstOfMonth),
        interval: "day",
      };
    }
    case "year": {
      const start = startOf(today.slice(0, 4) + "-01-01");
      return { start, end: Math.max(now, start + 1), interval: "day" };
    }
    case "12mo": {
      const start = startOf(monthShift(today.slice(0, 8) + "01", -11));
      return { start, end: Math.max(now, start + 1), interval: "month" };
    }
    case "all":
      return { start: 0, end: Math.max(1, now), interval: "month" };
  }
}

export type ShareLink = {
  id: string;
  siteId: string;
  name: string;
  slug: string;
  hasPassword: boolean;
  segmentId: string | null;
  lockedPeriod: string | null;
  allowEmbed: boolean;
  expiresAt: number | null;
  revokedAt: number | null;
  createdAt: number;
};

export type CreateShareLinkInput = {
  name: string;
  password?: string | null;
  segmentId?: string | null;
  lockedPeriod?: string | null;
  allowEmbed: boolean;
  expiresAt?: number | null;
};

/** Public locked-segment badge metadata; never includes raw segment filter predicates. */
export type ShareLinkSegmentSummary = {
  id: string;
  name: string;
};

export type ShareLinkAccess = {
  slug: string;
  name: string;
  requiresPassword: boolean;
  unlocked: boolean;
  allowEmbed: boolean;
  lockedPeriod: string | null;
  lockedSegment: ShareLinkSegmentSummary | null;
  site: Site | null;
};

const maxExpirySpanMs = 10 * 366 * 86_400_000;
const allowedCreateKeys = new Set([
  "name",
  "password",
  "segmentId",
  "lockedPeriod",
  "allowEmbed",
  "expiresAt",
]);

export function validShareLinkName(raw: unknown): string {
  const name = typeof raw === "string" ? raw.trim() : "";
  const length = [...name].length;
  if (!length || length > maxShareLinkNameLength || /[\u0000-\u001f\u007f]/.test(name))
    throw new HttpError(
      400,
      `Share link name must be 1–${maxShareLinkNameLength} characters`,
    );
  return name;
}

export function validShareLinkPassword(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === "") return null;
  if (
    typeof raw !== "string" ||
    !raw.trim() ||
    raw.length < minShareLinkPasswordLength ||
    raw.length > maxShareLinkPasswordLength ||
    /[\u0000-\u001f\u007f]/.test(raw)
  )
    throw new HttpError(
      400,
      `Share link password must be ${minShareLinkPasswordLength}–${maxShareLinkPasswordLength} characters`,
    );
  return raw;
}

export function validShareLinkLockedPeriod(raw: unknown): ShareLinkLockedPeriod | null {
  if (raw === undefined || raw === null || raw === "") return null;
  if (
    typeof raw !== "string" ||
    !(shareLinkLockedPeriods as readonly string[]).includes(raw)
  )
    throw new HttpError(400, "Invalid locked period");
  return raw as ShareLinkLockedPeriod;
}

export function validShareLinkExpiresAt(raw: unknown, now = Date.now()): number | null {
  if (raw === undefined || raw === null || raw === "") return null;
  let at = Number.NaN;
  if (typeof raw === "number") at = raw;
  else if (
    typeof raw === "string" &&
    /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2}))?$/.test(
      raw,
    )
  )
    at = Date.parse(raw);
  if (!Number.isSafeInteger(at) || at <= now || at > now + maxExpirySpanMs)
    throw new HttpError(
      400,
      "Expiration time must be in the future and within 10 years",
    );
  return at;
}

export function validCreateShareLinkInput(
  raw: unknown,
  now = Date.now(),
): CreateShareLinkInput {
  const v = object(raw);
  for (const key of Object.keys(v)) {
    if (!allowedCreateKeys.has(key))
      throw new HttpError(400, `Unknown share link field: ${key.slice(0, 40)}`);
  }
  const name = validShareLinkName(v.name);
  const password = validShareLinkPassword(v.password);
  let segmentId: string | null = null;
  if (v.segmentId !== undefined && v.segmentId !== null && v.segmentId !== "") {
    if (
      typeof v.segmentId !== "string" ||
      !v.segmentId.trim() ||
      v.segmentId.length > 200 ||
      /[\u0000-\u001f\u007f]/.test(v.segmentId)
    )
      throw new HttpError(400, "Invalid segmentId");
    segmentId = v.segmentId.trim();
  }
  const lockedPeriod = validShareLinkLockedPeriod(v.lockedPeriod);
  let allowEmbed = false;
  if (v.allowEmbed !== undefined) {
    if (typeof v.allowEmbed !== "boolean")
      throw new HttpError(400, "allowEmbed must be a boolean");
    allowEmbed = v.allowEmbed;
  }
  const expiresAt = validShareLinkExpiresAt(v.expiresAt, now);
  return {
    name,
    password,
    segmentId,
    lockedPeriod,
    allowEmbed,
    expiresAt,
  };
}
