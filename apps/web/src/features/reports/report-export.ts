import { hasBreakdownSessionMetrics, type DimensionReport } from "@evumi/shared";

function revenueCells(row: DimensionReport["rows"][number]): [unknown, unknown] {
  if (row.reportingRevenue) {
    return [row.reportingRevenue.total, row.reportingRevenue.currency];
  }
  if (row.revenue && row.revenue.length === 1) {
    return [row.revenue[0]!.total, row.revenue[0]!.currency];
  }
  if (row.revenue && row.revenue.length > 1) {
    return [
      row.revenue.map((entry) => String(entry.total)).join("; "),
      row.revenue.map((entry) => entry.currency).join("; "),
    ];
  }
  return ["", ""];
}

/** Export the visible page in server order, retaining exact numeric values. */
export function reportCsv(report: DimensionReport) {
  const sessionMetrics = hasBreakdownSessionMetrics(report.dimension);
  const pageEngagement =
    report.dimension === "page" &&
    report.rows.some((row) => row.timeOnPage != null || row.scrollDepth != null);
  const hasRevenue = report.rows.some(
    (row) => (row.revenue && row.revenue.length > 0) || !!row.reportingRevenue,
  );
  const cell = (value: unknown) => {
    let text = value == null ? "" : String(value);
    if (/^[=+\-@\t\r]/.test(text)) text = "'" + text;
    return '"' + text.replaceAll('"', '""') + '"';
  };
  return [
    [
      "name",
      "visitors",
      "pageviews",
      "events",
      ...(sessionMetrics ? ["bounce_rate", "visit_duration_seconds"] : []),
      ...(pageEngagement ? ["time_on_page_seconds", "scroll_depth_percent"] : []),
      ...(hasRevenue ? ["revenue_total", "revenue_currency"] : []),
    ],
    ...report.rows.map((row) => [
      row.name,
      row.visitors,
      row.pageviews,
      row.events,
      ...(sessionMetrics ? [row.bounceRate, row.visitDuration] : []),
      ...(pageEngagement ? [row.timeOnPage, row.scrollDepth] : []),
      ...(hasRevenue ? revenueCells(row) : []),
    ]),
  ]
    .map((row) => row.map(cell).join(","))
    .join("\r\n");
}
