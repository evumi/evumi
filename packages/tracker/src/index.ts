export { createTracker } from "./core.js";
export type { TrackerOptions, Tracker, Properties, EventOptions, PageviewOptions, TrackResult } from "./core.js";
export { normalizeRouteTemplate } from "./routes.js";
export { withPaymentAttribution } from "./payments.js";
export type { PaymentAttribution } from "./payments.js";
export type { CaptureExceptionOptions, ErrorCaptureOptions } from "./error-report.js";
export { ERROR_EVENT_NAME } from "./errors-contract.js";
export type { WebVitalsOptions, WebVitalMetric, WebVitalName, WebVitalRating } from "./vitals.js";
export { WEB_VITALS_EVENT_NAME } from "./vitals-thresholds.js";
