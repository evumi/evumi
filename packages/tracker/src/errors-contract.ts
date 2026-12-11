/**
 * The one definition of the JavaScript error event contract. The tracker builds the event
 * with it and the Evumi Errors report reads stored events with it. No imports, so servers and
 * reports can load it without the browser tracker.
 */

/** Custom event name sent by captureException and captureErrors. The Errors report reads this name. */
export const ERROR_EVENT_NAME = "JavaScript Error";

/** Where the failing code came from, judged by its top stack frame. */
export const ERROR_ORIGINS = ["own", "third-party", "inline", "unknown", "extension", "opaque"] as const;
export type ErrorOrigin = (typeof ERROR_ORIGINS)[number];
/** Origins that are not the site's own issues: counted in a noise bucket, never listed as issues. */
export const ERROR_NOISE_ORIGINS: readonly ErrorOrigin[] = ["extension", "opaque"];
/** How the error reached the tracker. */
export const ERROR_SOURCES = ["manual", "boundary", "window", "promise", "native"] as const;
export type ErrorSource = (typeof ERROR_SOURCES)[number];

/** Fingerprint of a filtered error: all noise of one origin shares it. */
export const ERROR_NOISE_FINGERPRINT = "0000000000000000";

/** Limits of the event properties. All sit inside the collector's custom-property limits (30 properties, 2000 bytes per value). */
export const ERROR_LIMITS = {
  messageChars: 300,
  typeChars: 80,
  releaseChars: 100,
  frames: 5,
  frameFunctionChars: 60,
  framePathChars: 120,
  /** UTF-8 bytes of the stack property. */
  stackBytes: 1200,
  maxPerPage: 10,
  dedupeWindowMs: 60_000,
} as const;
