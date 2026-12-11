/** Evumi's delivery overlay (retry identity, bounded buffer, backoff); see docs/delivery-retries.md. */
export declare const DELIVERY_TTL: number;
export type DeliveryResult = { status?: number; error?: Error; retryAfter?: string | null };
export type DeliveryCallback = (result: DeliveryResult) => void;
export interface DeliveryEnvironment {
  now(): number;
  monotonic(): number;
  uuid(): string;
  random(): number;
  enabled?(): boolean;
  storage?: {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
    removeItem(key: string): void;
  };
  later(callback: () => void, ms: number): unknown;
  cancel(timer: unknown): void;
  post(endpoint: string, body: string, callback: DeliveryCallback): () => void;
  beacon?(endpoint: string, body: string): boolean;
  size?(json: string): number;
}
export interface Delivery {
  send(endpoint: string, payload: Record<string, unknown>, callback?: DeliveryCallback): void;
  wake(endpoint?: string, domain?: unknown): void;
  flush(): void;
}
export declare function createDelivery(env: DeliveryEnvironment): Delivery;
