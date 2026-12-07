import { createDelivery } from './reliable-transport';
declare const COMPILE_COMPAT: boolean;
let delivery: ReturnType<typeof createDelivery> | undefined;
const identities = new Map<string, string>();
export function sendRequest(endpoint: string, payload: Record<string, unknown>, options?: { callback?: (result: { status?: number; error?: Error }) => void }) {
  if (!delivery) {
    let storage: Storage | undefined;
    try { storage = window.sessionStorage; } catch { /* In-memory fallback. */ }
    delivery = createDelivery({
      enabled: () => { try { return window.localStorage.plausible_ignore !== 'true'; } catch { return true; } },
      now: () => Date.now(), monotonic: () => performance.now(), random: () => Math.random(), storage,
      uuid: () => {
        const bytes = crypto.getRandomValues(new Uint8Array(16));
        bytes[6] = (bytes[6]! & 15) | 64;
        bytes[8] = (bytes[8]! & 63) | 128;
        const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
        return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
      },
      later: (fn, ms) => setTimeout(fn, ms), cancel: timer => clearTimeout(timer as ReturnType<typeof setTimeout>),
      post: (url, body, callback) => {
        if (COMPILE_COMPAT || !window.fetch) {
          const xhr = new XMLHttpRequest();
          xhr.open('POST', url, true);
          xhr.setRequestHeader('Content-Type', 'text/plain');
          xhr.onreadystatechange = () => { if (xhr.readyState === 4) callback({ status: xhr.status, retryAfter: xhr.getResponseHeader('Retry-After') }); };
          xhr.onerror = () => callback({ error: new Error('Tracker network error') });
          xhr.send(body);
          return () => xhr.abort();
        }
        const controller = new AbortController();
        fetch(url, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, keepalive: true, body, signal: controller.signal })
          .then(response => callback({ status: response.status, retryAfter: response.headers.get('Retry-After') }))
          .catch(error => callback({ error }));
        return () => controller.abort();
      },
      beacon: (url, body) => typeof navigator.sendBeacon === 'function' && navigator.sendBeacon(url, new Blob([body], { type: 'text/plain' })),
    });
    window.addEventListener('online', () => delivery!.wake());
    window.addEventListener('pageshow', () => delivery!.wake());
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') delivery!.wake();
      else delivery!.flush();
    });
    window.addEventListener('pagehide', () => delivery!.flush());
  }
  const key = typeof payload.d === 'string' ? JSON.stringify([endpoint, payload.d]) : undefined;
  const id = typeof payload.evumi_id === 'string' && payload.evumi_id ? payload.evumi_id : undefined;
  let outgoing = payload;
  if (key) {
    if (payload.n === 'engagement') {
      if (!id) {
        const stored = identities.get(key);
        if (stored) outgoing = { ...payload, evumi_id: stored };
      }
    } else if (id) {
      identities.delete(key);
      identities.set(key, id);
      if (identities.size > 64) identities.delete(identities.keys().next().value!);
    } else if (payload.n === 'pageview') {
      identities.delete(key);
    }
  }
  delivery.send(endpoint, outgoing, options?.callback);
}
