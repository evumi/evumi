export type Payload = { n: string; u: string; d: string; [key: string]: unknown };
export function init(options: Record<string, unknown>): void;
export function track(name: string, options?: Record<string, unknown>): void;
