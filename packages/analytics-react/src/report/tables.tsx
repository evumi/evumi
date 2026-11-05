import { DataTableProvider } from "@evumi/data-table";
import { ReportRows } from "../../../../apps/web/src/features/reports/report-rows";
import type { DimensionReport as SharedDimensionReport, ReportDimension } from "@evumi/shared";
import type { ReactNode } from "react";
import { useEvumi } from "../provider";
import type { DimensionReport } from "../types";
import { formatExactNumber, formatPercent } from "./format";

export type Column = { label: string; numeric?: boolean };

export function Table({ columns, rows }: { columns: Column[]; rows: ReactNode[][] }) {
  return (
    <table className="ev:w-full ev:text-[0.8125rem] ev:tabular-nums">
      <thead>
        <tr className="ev:text-left ev:text-[var(--evumi-muted-foreground)]">
          {columns.map((column) => (
            <th key={column.label} className={`ev:font-medium ${column.numeric ? "ev:text-right" : ""}`}>
              {column.label}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((cells, rowIndex) => (
          <tr key={rowIndex} className="ev:border-t ev:border-[var(--evumi-border)]">
            {cells.map((cell, cellIndex) => {
              const numeric = columns[cellIndex]?.numeric;
              const first = cellIndex === 0;
              return (
                <td
                  key={cellIndex}
                  className={`ev:py-1.5 ${numeric ? "ev:text-right" : ""} ${first ? "ev:max-w-0 ev:truncate" : ""}`}
                  title={first && typeof cell === "string" ? cell : undefined}
                >
                  {cell}
                </td>
              );
            })}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

declare const __EVUMI_BRAND_ICONS__: Record<string, string> | undefined;
export const brandIconUrl = (file: string) => {
  try { return __EVUMI_BRAND_ICONS__?.[file]; } catch { return undefined; }
};

export function BreakdownTable({ report }: { report: DimensionReport }) {
  const { locale } = useEvumi();
  return <DataTableProvider locale={locale === "zh-CN" ? "zh" : "en"}><ReportRows assetUrl={brandIconUrl} locale={locale} data={report as unknown as SharedDimensionReport} dimension={report.dimension as ReportDimension} filterable={false} onFilter={() => {}} /></DataTableProvider>;
}
