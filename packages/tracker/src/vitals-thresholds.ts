/**
 * The one definition of the Web Vitals event contract and Google's rating thresholds.
 * The tracker rates each sample with it and the Evumi report classifies stored samples
 * with it. No imports, so servers and reports can load it without the browser tracker.
 */
export type WebVitalName = "LCP" | "CLS" | "INP" | "TTFB" | "FCP";
export type WebVitalRating = "good" | "needs-improvement" | "poor";

/** Custom event name sent by captureWebVitals unless overridden. The report reads this name. */
export const WEB_VITALS_EVENT_NAME = "Web Vitals";

/** Every metric the tracker can report, in its default capture order. */
export const WEB_VITAL_NAMES: readonly WebVitalName[] = ["LCP", "CLS", "INP", "TTFB", "FCP"];

/** [good, poor]: a value up to `good` is good, above `poor` is poor. Milliseconds, except unitless CLS. */
export const WEB_VITAL_THRESHOLDS: Readonly<Record<WebVitalName, readonly [number, number]>> = {
  LCP: [2500, 4000],
  CLS: [0.1, 0.25],
  INP: [200, 500],
  TTFB: [800, 1800],
  FCP: [1800, 3000],
};

/** Classify a metric value using Google's Core Web Vitals thresholds. */
export function rateWebVital(name: WebVitalName, value: number): WebVitalRating {
  const [good, poor] = WEB_VITAL_THRESHOLDS[name];
  if (value <= good) return "good";
  if (value <= poor) return "needs-improvement";
  return "poor";
}
