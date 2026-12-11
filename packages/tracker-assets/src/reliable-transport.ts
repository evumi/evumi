/** Evumi transport overlay. Vendored Plausible event/engagement capture stays unchanged. */
export const DELIVERY_TTL = 300_000;
const MAX_EVENTS = 64;
const MAX_BYTES = 256_000;
const REQUEST_TIMEOUT = 8_000;
const MAX_IN_FLIGHT = 8;
type Payload = Record<string, unknown>;
type Result = { status?: number; error?: Error; retryAfter?: string | null };
type Callback = (result: Result) => void;
type Saved = { payload: Payload; created: number };
type Pending = Saved & { start: number; age: number; callback?: Callback; sending?: boolean; beaconed?: boolean };
export type DeliveryEnvironment = {
  now(): number;
  monotonic(): number;
  uuid(): string;
  random(): number;
  enabled?(): boolean;
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
  later(callback: () => void, ms: number): unknown;
  cancel(timer: unknown): void;
  post(endpoint: string, body: string, callback: Callback): () => void;
  /** Fire-and-forget delivery that survives page unload (navigator.sendBeacon). */
  beacon?(endpoint: string, body: string): boolean;
  /** UTF-8 byte length of serialized JSON. Defaults to Blob; React Native passes its own, since a Blob there is a native resource. */
  size?(json: string): number;
};

export function createDelivery(env: DeliveryEnvironment) {
  const lanes = new Map<string, { send(payload: Payload, callback?: Callback): void; wake(): void; flush(): void }>();
  const bytes = (value: unknown) => { const json = JSON.stringify(value); return env.size ? env.size(json) : new Blob([json]).size; };
  function lane(endpoint: string, domain: unknown) {
    const key = 'evumi:delivery:v1:' + JSON.stringify([endpoint, domain]);
    const existing = lanes.get(key);
    if (existing) return existing;
    let pending: Pending[] = [], timer: unknown, attempt = 0, next = 0;
    const age = (item: Pending) => Math.max(0, item.age + env.monotonic() - item.start, env.now() - item.created);
    function persist() {
      try {
        if (pending.length) env.storage?.setItem(key, JSON.stringify(pending.map(({ payload, created }) => ({ payload, created }))));
        else env.storage?.removeItem(key);
      } catch { /* Storage denied/full: the bounded in-memory queue still retries. */ }
    }
    try {
      const raw = env.storage?.getItem(key);
      if (raw && raw.length <= MAX_BYTES) {
        const saved: Saved[] = JSON.parse(raw);
        if (Array.isArray(saved) && saved.length <= MAX_EVENTS && bytes(saved) <= MAX_BYTES) {
          pending = saved.filter(item => item && Number.isSafeInteger(item.created)
            && env.now() >= item.created && env.now() - item.created < DELIVERY_TTL
            && item.payload?.d === domain && typeof item.payload.u === 'string'
            && typeof item.payload.n === 'string'
            && typeof item.payload.evumi_event_id === 'string'
            && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(item.payload.evumi_event_id))
            .map(item => ({ ...item, age: env.now() - item.created, start: env.monotonic() }));
        }
      }
    } catch { /* A corrupt buffer must not break the host page. */ }
    function notify(item: Pending, result: Result) {
      try { item.callback?.(result); } catch { /* Host callback is outside delivery state. */ }
    }
    function expire() {
      const stale = pending.filter(item => age(item) >= DELIVERY_TTL);
      pending = pending.filter(item => age(item) < DELIVERY_TTL);
      persist();
      for (const item of stale) notify(item, { error: new Error('Tracker delivery expired after 5 minutes') });
    }
    // A healthy lane sends each event at once, like Plausible: waiting behind a slow response loses
    // queued events when the page is left. After a failure it probes with the oldest event alone,
    // so an outage is not hammered and later events (engagement) cannot overtake a retried pageview.
    function pump() {
      env.cancel(timer);
      if (env.enabled && !env.enabled()) {
        const cancelled = pending;
        pending = [];
        persist();
        for (const item of cancelled) notify(item, {});
        return;
      }
      expire();
      if (!pending.length) { attempt = 0; next = 0; return; }
      if (attempt) {
        if (pending.some(item => item.sending)) return;
        if (env.monotonic() < next) {
          timer = env.later(pump, Math.min(next - env.monotonic(), DELIVERY_TTL - age(pending[0]!)));
          return;
        }
        deliver(pending[0]!);
        return;
      }
      for (const item of pending) {
        if (pending.filter(other => other.sending).length >= MAX_IN_FLIGHT) break;
        if (!item.sending) deliver(item);
      }
    }
    function deliver(item: Pending) {
      item.sending = true;
      let done = false, abort = () => {};
      const timeout = env.later(() => {
        finish({ error: new Error('Tracker request timed out') });
        abort();
      }, Math.min(REQUEST_TIMEOUT, DELIVERY_TTL - age(item)));
      function finish(result: Result) {
        if (done) return;
        done = true;
        env.cancel(timeout);
        item.sending = false;
        // Expired or cancelled while in flight: already reported.
        if (!pending.includes(item)) return;
        const retry = !!result.error || result.status === 0 || result.status === 408 || result.status === 429 || (result.status !== undefined && result.status >= 500);
        if (!retry) {
          pending = pending.filter(other => other !== item);
          persist();
          // Any acknowledgement shows the collector is reachable again.
          attempt = 0;
          next = 0;
          notify(item, result);
        } else {
          const backoff = Math.min(30_000, 1000 * 2 ** Math.min(attempt++, 5)) * (0.75 + env.random() * 0.5);
          const header = result.retryAfter?.trim();
          const retryAfter = header ? (/^\d+(?:\.\d+)?$/.test(header) ? Number(header) * 1000 : Date.parse(header) - env.now()) : 0;
          next = Math.max(next, env.monotonic() + Math.max(backoff, Number.isFinite(retryAfter) ? retryAfter : 0));
        }
        timer = env.later(pump, 0);
      }
      try {
        abort = env.post(endpoint, JSON.stringify({ ...item.payload, evumi_qt: Math.floor(age(item)) }), finish);
      } catch (error) { finish({ error: error instanceof Error ? error : new Error('Tracker network error') }); }
    }
    const state = {
      send(payload: Payload, callback?: Callback) {
        // Snapshot properties now; later application mutations cannot change a retry.
        let copy: Payload;
        try { copy = JSON.parse(JSON.stringify({ ...payload, evumi_event_id: env.uuid() })); }
        catch { callback?.({ error: new Error('Unable to prepare tracker delivery') }); return; }
        const item: Pending = { payload: copy!, created: env.now(), age: 0, start: env.monotonic(), callback };
        if (pending.length >= MAX_EVENTS || bytes(copy) > 60_000 || bytes([...pending.map(p => ({ payload: p.payload, created: p.created })), { payload: copy, created: item.created }]) > MAX_BYTES) {
          callback?.({ error: new Error('Tracker delivery buffer is full or event is too large') });
          return;
        }
        pending.push(item);
        persist(); // Save before sending, including the response-lost case.
        pump();
      },
      wake() {
        // Back on the page: a beacon's outcome is unknown (it may have met a 500/503), so the next
        // departure beacons every still-buffered event again. Duplicates are deduplicated by ID.
        for (const item of pending) item.beaconed = false;
        pump();
      },
      // The page is being left: events still waiting (backoff, in-flight limit) would otherwise only
      // be retried if the visitor returns to this site in the same tab. Beacon them now; they stay
      // buffered because the outcome is unknown, and the collector deduplicates by event ID.
      flush() {
        if (!env.beacon || (env.enabled && !env.enabled())) return;
        expire();
        for (const item of pending) {
          if (item.sending || item.beaconed) continue;
          try { item.beaconed = env.beacon(endpoint, JSON.stringify({ ...item.payload, evumi_qt: Math.floor(age(item)) })); }
          catch { /* Beacon unavailable or over quota: the buffer remains for a later visit. */ }
        }
      },
    };
    lanes.set(key, state);
    persist();
    return state;
  }
  return {
    send(endpoint: string, payload: Payload, callback?: Callback) { lane(endpoint, payload.d).send(payload, callback); },
    wake(endpoint?: string, domain?: unknown) {
      if (endpoint !== undefined && domain !== undefined) lane(endpoint, domain);
      for (const state of lanes.values()) state.wake();
    },
    flush() { for (const state of lanes.values()) state.flush(); },
  };
}
