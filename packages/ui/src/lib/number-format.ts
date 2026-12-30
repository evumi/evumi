import { getLocale } from '@evumi/i18n';

const exactFormatters = new Map<string, Intl.NumberFormat>();
const compactFormatter = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });

function exactFormatterFor(locale: string): Intl.NumberFormat {
  let fmt = exactFormatters.get(locale);
  if (!fmt) {
    fmt = new Intl.NumberFormat(locale);
    exactFormatters.set(locale, fmt);
  }
  return fmt;
}

export function formatExactNumber(value: number | null | undefined): string {
  return value == null || !Number.isFinite(value) ? '—' : exactFormatterFor(getLocale()).format(value);
}
/** Presentation only. Never use compact values in exports, queries, or calculations. */
export function formatNumber(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '—';
  if (Math.abs(value) < 5_000) return formatExactNumber(value);
  // Consistent k/M/B notation in both console languages, rather than locale-dependent 万.
  return compactFormatter.format(value).replace('K', 'k');
}
