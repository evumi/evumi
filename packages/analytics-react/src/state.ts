import { useCallback, useState } from "react";
import type { RangePreset } from "./time";
import type { ReportInterval } from "./types";

export type ReportState = {
  range: { preset: RangePreset } | { start: string; end: string };
  interval?: ReportInterval;
};

export const defaultReportState: ReportState = {
  range: { preset: "28d" },
};

/** Controlled when `state` is passed; otherwise the component keeps its own copy. */
export function useReportState(
  controlled: ReportState | undefined,
  onChange: ((next: ReportState) => void) | undefined,
  initial: ReportState | undefined,
): [ReportState, (next: ReportState) => void] {
  const [internal, setInternal] = useState(initial ?? defaultReportState);
  const setState = useCallback(
    (next: ReportState) => {
      if (controlled === undefined) setInternal(next);
      onChange?.(next);
    },
    [controlled, onChange],
  );
  return [controlled ?? internal, setState];
}
