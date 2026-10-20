export type Payload = { n: string; u: string; d: string; [key: string]: unknown };
export interface Upstream {
  init(options: Record<string, unknown>): void;
  track(name: string, options?: Record<string, unknown>): void;
}
/** Evaluates the bundled upstream tracker once, on first browser use. */
export function upstream(): Upstream;
