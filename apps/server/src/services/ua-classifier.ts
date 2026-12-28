import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import type { Subprocess } from "bun";
import type { BotDecision } from "./bot-rules";

// Per-process 128-bit salted digest so LRU keys never retain raw User-Agent strings
// and cache lookups avoid OpenSSL SHA-256 overhead on every event.
const uaSaltA = randomBytes(8).readBigUInt64LE(0);
const uaSaltB = randomBytes(8).readBigUInt64LE(0);
function uaCacheKey(ua: string): string {
  return `${Bun.hash.wyhash(ua, uaSaltA).toString(36)}:${Bun.hash.wyhash(ua, uaSaltB).toString(36)}`;
}

// Bot classification with a hard bound on work. A synchronous regex cannot be
// interrupted in-process (Promise.race does not stop it, and Bun's Worker.terminate
// lets the thread keep running), so the rules run in one child process that is
// SIGKILLed when a request exceeds its timeout.
//
// Fallback: a User-Agent that is too long, times out, waits too long, or arrives
// while the child is unavailable is *unclassified*. It is counted as a human
// visit, gets no bot diagnostic, and increments a counter in /health/ready.
// It is never treated as a confirmed bot. A timed-out User-Agent is cached by
// its digest in the bounded LRU for a minute so repeat floods of that hostile
// input return immediately without respawning the child or degrading unrelated
// User-Agents.

export type AgentStatus = "classified" | "too_long" | "timeout" | "overloaded" | "unavailable";
export type AgentClassification = BotDecision & { status: AgentStatus };
export type AgentClassifierStats = Record<Exclude<AgentStatus, "classified">, number> & { restarts: number };
export type AgentClassifier = {
  classify(userAgent: string): Promise<AgentClassification>;
  stats(): AgentClassifierStats;
  close(): void;
};
export type AgentClassifierOptions = {
  /** Wall-clock limit for one classification inside the child. */
  timeoutMs?: number;
  /** Longest time a request may wait for the child before falling back. */
  maxWaitMs?: number;
  maxQueue?: number;
  maxLength?: number;
  cacheSize?: number;
  /** How long a timed-out User-Agent digest stays cached before retrying classification. */
  timeoutCacheTtlMs?: number;
  entry?: string;
};

const UNCLASSIFIED: Record<AgentStatus, AgentClassification> = {
  classified: Object.freeze({ bot: false, detector: null, label: null, status: "classified" as const }),
  too_long: Object.freeze({ bot: false, detector: null, label: null, status: "too_long" as const }),
  timeout: Object.freeze({ bot: false, detector: null, label: null, status: "timeout" as const }),
  overloaded: Object.freeze({ bot: false, detector: null, label: null, status: "overloaded" as const }),
  unavailable: Object.freeze({ bot: false, detector: null, label: null, status: "unavailable" as const }),
};
const unclassified = (status: AgentStatus): AgentClassification => UNCLASSIFIED[status];

export function createAgentClassifier(options: AgentClassifierOptions = {}): AgentClassifier {
  const timeoutMs = options.timeoutMs ?? boundedEnv("UA_CLASSIFIER_TIMEOUT_MS", 200);
  const maxWaitMs = options.maxWaitMs ?? 250;
  const maxQueue = options.maxQueue ?? 256;
  const maxLength = options.maxLength ?? 1024;
  const cacheSize = options.cacheSize ?? 32_768;
  const timeoutCacheTtlMs = options.timeoutCacheTtlMs ?? 60_000;
  const entry = options.entry ?? resolve(import.meta.dir, "ua-classifier-process.ts");
  type CacheEntry = { result: AgentClassification; expiresAt?: number };
  // Keyed by a salted 128-bit digest, so the cache does not retain raw User-Agent strings.
  const cache = new Map<string, CacheEntry>();
  type Waiter = { resolve: (r: AgentClassification) => void; wait?: ReturnType<typeof setTimeout> };
  type Item = { id: number; ua: string; key: string; waiters: Waiter[] };
  const queue: Item[] = [];
  const inFlight = new Map<string, Item>();
  const stats: AgentClassifierStats = { too_long: 0, timeout: 0, overloaded: 0, unavailable: 0, restarts: 0 };
  let child: Subprocess | null = null, ready = false, starting = false, closed = false;
  let current: Item | null = null, timer: ReturnType<typeof setTimeout> | undefined;
  let startup: ReturnType<typeof setTimeout> | undefined;
  let restart: ReturnType<typeof setTimeout> | undefined;
  let nextId = 0, lastWarning = 0, restartAfter = 0, spawns = 0, generation = 0;
  const recentTimeouts: number[] = [];
  const timeoutBackoffWindowMs = 10_000;
  const timeoutBackoffMs = 1000;

  function warn(status: AgentStatus) {
    stats[status as keyof AgentClassifierStats]++;
    const now = Date.now();
    if (now - lastWarning < 60_000) return;
    lastWarning = now;
    console.warn(`User-Agent classification ${status}; affected events are counted as unclassified`);
  }
  function finish(item: Item, result: AgentClassification) {
    if (inFlight.get(item.key) === item) inFlight.delete(item.key);
    const waiters = item.waiters.splice(0);
    for (const waiter of waiters) {
      clearTimeout(waiter.wait);
      if (result.status !== "classified") warn(result.status);
      waiter.resolve(result);
    }
  }
  function kill() {
    const old = child;
    child = null; ready = false; starting = false; generation++;
    clearTimeout(startup); clearTimeout(restart);
    try { old?.kill(9); } catch {}
  }
  function spawn() {
    if (child || starting || closed) return;
    // Every path observes the crash deadline, including a new request arriving
    // after the previous request exited with an empty queue. Use a monotonic clock.
    const delay = Math.max(0, restartAfter - performance.now());
    starting = true;
    const attempt = ++generation;
    restart = setTimeout(() => {
      restart = undefined;
      if (closed || attempt !== generation) return;
      if (spawns++ > 0) stats.restarts++;
      let proc: Subprocess;
      try {
        proc = Bun.spawn([process.execPath, "--smol", entry], {
          stdin: "ignore", stdout: "ignore", stderr: "ignore", serialization: "json",
          ipc(message: { ready?: boolean; id?: number; result?: BotDecision }) {
            if (proc !== child) return;
            if (message.ready) { ready = true; starting = false; clearTimeout(startup); pump(); return; }
            if (!current || message.id !== current.id || !message.result) return;
            clearTimeout(timer);
            const item = current; current = null;
            const classification: AgentClassification = Object.freeze({ ...message.result, status: "classified" });
            remember(item.key, classification);
            finish(item, classification);
            pump();
          },
          onExit() {
            if (proc !== child) return;
            child = null; ready = false; starting = false;
            restartAfter = performance.now() + 1000;
            clearTimeout(timer); clearTimeout(startup);
            if (current) { const item = current; current = null; finish(item, unclassified("unavailable")); }
            if (queue.length) spawn();
          },
        });
      } catch {
        starting = false;
        restartAfter = performance.now() + 1000;
        for (const item of queue.splice(0)) finish(item, unclassified("unavailable"));
        return;
      }
      proc.unref();
      child = proc;
      // A child that never becomes ready is replaced, and waiting requests fall back.
      startup = setTimeout(() => { if (proc === child && !ready) { kill(); restartAfter = performance.now() + 1000; if (queue.length) spawn(); } }, 10_000);
    }, delay);
  }
  function cachedResult(key: string): AgentClassification | undefined {
    const entry = cache.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt !== undefined && Date.now() >= entry.expiresAt) {
      cache.delete(key);
      return undefined;
    }
    cache.delete(key);
    cache.set(key, entry);
    return entry.result;
  }
  function remember(key: string, result: AgentClassification, expiresAt?: number) {
    cache.delete(key);
    cache.set(key, { result: Object.freeze(result), expiresAt });
    if (cache.size > cacheSize) cache.delete(cache.keys().next().value!);
  }
  function pump() {
    if (closed || current) return;
    while (queue.length) {
      const hit = cachedResult(queue[0]!.key);
      if (!hit) break;
      finish(queue.shift()!, hit);
    }
    if (!queue.length) return;
    if (!child || !ready) return spawn();
    const item = queue.shift()!;
    for (const waiter of item.waiters) clearTimeout(waiter.wait);
    current = item;
    timer = setTimeout(() => {
      if (current !== item) return;
      current = null;
      kill();
      // Bounded timeout-rate backoff: a single stray timeout recovers immediately, while
      // repeated / nonce-randomized ReDoS floods back off >=1s instead of tight respawn loops.
      const nowMono = performance.now();
      while (recentTimeouts.length && nowMono - recentTimeouts[0]! > timeoutBackoffWindowMs) {
        recentTimeouts.shift();
      }
      recentTimeouts.push(nowMono);
      if (recentTimeouts.length > 16) recentTimeouts.shift();
      if (recentTimeouts.length >= 2) {
        restartAfter = Math.max(restartAfter, nowMono + timeoutBackoffMs);
      }
      remember(item.key, unclassified("timeout"), Date.now() + timeoutCacheTtlMs);
      finish(item, unclassified("timeout"));
      pump();
    }, timeoutMs);
    try { child.send({ id: item.id, ua: item.ua }); }
    catch { clearTimeout(timer); current = null; kill(); restartAfter = performance.now() + 1000; finish(item, unclassified("unavailable")); pump(); }
  }

  return {
    async classify(userAgent) {
      // Plausible never treats an empty User-Agent as a bot; no regex work is needed.
      if (!userAgent) return unclassified("classified");
      if (closed) { warn("unavailable"); return unclassified("unavailable"); }
      if (userAgent.length > maxLength) { warn("too_long"); return unclassified("too_long"); }
      const key = uaCacheKey(userAgent);
      const cached = cachedResult(key);
      if (cached) {
        if (cached.status !== "classified") warn(cached.status);
        return cached;
      }
      // Singleflight coalescing: concurrent identical misses share one IPC classification.
      const existing = inFlight.get(key);
      if (existing) {
        return new Promise<AgentClassification>((resolve) => {
          const waiter: Waiter = { resolve };
          if (existing !== current) {
            waiter.wait = setTimeout(() => {
              const idx = existing.waiters.indexOf(waiter);
              if (idx < 0) return;
              existing.waiters.splice(idx, 1);
              if (!existing.waiters.length) {
                const qIdx = queue.indexOf(existing);
                if (qIdx >= 0) queue.splice(qIdx, 1);
                if (inFlight.get(key) === existing) inFlight.delete(key);
              }
              warn("overloaded");
              resolve(unclassified("overloaded"));
            }, maxWaitMs);
          }
          existing.waiters.push(waiter);
        });
      }
      if (queue.length >= maxQueue) { warn("overloaded"); return unclassified("overloaded"); }
      return new Promise<AgentClassification>((resolve) => {
        const waiter: Waiter = { resolve };
        const item: Item = { id: ++nextId, ua: userAgent, key, waiters: [waiter] };
        waiter.wait = setTimeout(() => {
          const idx = item.waiters.indexOf(waiter);
          if (idx < 0) return;
          item.waiters.splice(idx, 1);
          if (!item.waiters.length) {
            const qIdx = queue.indexOf(item);
            if (qIdx >= 0) queue.splice(qIdx, 1);
            if (inFlight.get(key) === item) inFlight.delete(key);
          }
          warn("overloaded");
          resolve(unclassified("overloaded"));
        }, maxWaitMs);
        inFlight.set(key, item);
        queue.push(item);
        pump();
      });
    },
    stats: () => ({ ...stats }),
    close() {
      closed = true;
      clearTimeout(timer); clearTimeout(startup);
      kill();
      if (current) { const item = current; current = null; finish(item, unclassified("unavailable")); }
      for (const item of queue.splice(0)) finish(item, unclassified("unavailable"));
    },
  };
}

function boundedEnv(name: string, fallback: number) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 10 || value > 5000) throw new Error(`${name} must be an integer between 10 and 5000`);
  return value;
}
