/** Coverage is report-specific: different aggregate tables cannot be joined into invented visits. */
export type HistoryRange = { importId: string; source: string; dataset: string; start: number; end: number; timezone: string };
export type HistoryExclusion = HistoryRange & { reason: 'disabled'|'unsupported_filters'|'unsupported_dimension'|'dataset_missing'|'dimension_missing'|'timezone_mismatch'|'intraday'|'partial_day'|'city_identifier' };
export type HistoryCoverage = {
  included: HistoryRange[];
  excluded: HistoryExclusion[];
  unavailableMetrics: string[];
  dailyAggregates: boolean;
  groupedVisitors: boolean;
  denominatorUnavailable?: boolean;
};
