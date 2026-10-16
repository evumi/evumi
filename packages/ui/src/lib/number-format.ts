import { getLocale } from '@evumi/i18n';
export function formatExactNumber(value: number | null | undefined): string {
  return value == null || !Number.isFinite(value) ? '—' : new Intl.NumberFormat(getLocale()).format(value);
}
/** Presentation only. Never use compact values in exports, queries, or calculations. */
export function formatNumber(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '—';
  if (Math.abs(value) < 5_000) return formatExactNumber(value);
  // Consistent k/M/B notation in both console languages, rather than locale-dependent 万.
  return new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 })
    .format(value).replace('K', 'k');
}
