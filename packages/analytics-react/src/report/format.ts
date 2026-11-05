/** Presentation only. Never use compact values in exports or calculations. */
export function formatNumber(value: number | null | undefined, locale: string): string {
  if (value == null || !Number.isFinite(value)) return "—";
  if (Math.abs(value) < 5_000) return formatExactNumber(value, locale);
  return new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 }).format(value).replace("K", "k");
}

export function formatExactNumber(value: number | null | undefined, locale: string): string {
  return value == null || !Number.isFinite(value) ? "—" : new Intl.NumberFormat(locale).format(value);
}

export function formatPercent(value: number | null | undefined): string {
  return value == null || !Number.isFinite(value) ? "—" : `${value.toFixed(1)}%`;
}

/** Visit duration arrives in seconds and is shown as minutes:seconds, matching Evumi's reports. */
export function formatDuration(seconds: number | null | undefined): string {
  if (seconds == null || !Number.isFinite(seconds)) return "—";
  const whole = Math.round(seconds);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}
