import { HttpError, type ReportDimension } from "./index";

export const RETENTION_MIN_DAYS = 7;
export const RETENTION_MAX_DAYS = 3650;

/** Standard presets for site data retention (`null` = keep forever). */
export const RETENTION_DAYS_OPTIONS = [null, 90, 180, 365, 730] as const;

export type RetentionPreset = (typeof RETENTION_DAYS_OPTIONS)[number];
export type RetentionDays = number | null;

export const SITE_EXPORT_FORMATS = [
  "plausible-zip",
  "events-csv",
  "events-ndjson",
] as const;

export type SiteExportFormat = (typeof SITE_EXPORT_FORMATS)[number];

export type SiteRetentionPolicy = {
  siteId: string;
  retentionDays: RetentionDays;
  updatedAt: number | null;
};

export type SitePurgeResult = {
  siteId: string;
  cutoff: number;
  deletedEvents: number;
  deletedSessions: number;
  deletedBots: number;
};

export type SiteDeleteResult = {
  siteId: string;
  teamId: string;
  domain: string;
  deletedEvents: number;
  deletedSessions: number;
  deletedBots: number;
};

export type SitePlausibleCsvFile = {
  filename: string;
  dataset: string;
  startDate: string;
  endDate: string;
  rows: number;
  csv: string;
};

export type SitePlausibleExportResult = {
  siteId: string;
  timezone: string;
  startDate: string;
  endDate: string;
  files: SitePlausibleCsvFile[];
};

export type SiteRawEventsExportResult = {
  siteId: string;
  format: "csv" | "ndjson";
  rows: number;
  truncated: boolean;
  content: string;
};

export type SiteFullBreakdownExportResult = {
  siteId: string;
  dimension: ReportDimension;
  rows: number;
  truncated: boolean;
  csv: string;
};

/**
 * Validates a retention period in days.
 * Accepts `null` (keep forever) or an integer between 7 and 3650 days (inclusive).
 */
export function validRetentionDays(raw: unknown): RetentionDays {
  if (raw === null) return null;
  if (
    typeof raw !== "number" ||
    !Number.isInteger(raw) ||
    raw < RETENTION_MIN_DAYS ||
    raw > RETENTION_MAX_DAYS
  ) {
    throw new HttpError(
      400,
      `Retention period must be null (keep forever) or an integer between ${RETENTION_MIN_DAYS} and ${RETENTION_MAX_DAYS} days`,
    );
  }
  return raw;
}

export function validSiteExportFormat(raw: unknown): SiteExportFormat {
  if (
    typeof raw !== "string" ||
    !(SITE_EXPORT_FORMATS as readonly string[]).includes(raw)
  ) {
    throw new HttpError(
      400,
      `Export format must be one of: ${SITE_EXPORT_FORMATS.join(", ")}`,
    );
  }
  return raw as SiteExportFormat;
}
