import { queueFault, redis } from "@evumi/queue";

export type AskLimitDecision =
  | { ok: true }
  | { ok: false; code: string; message: string; retryAfter: number };

export type AskLimitConfig = {
  perMinute: number;
  concurrent: number;
  leaseMs: number;
};

export interface AskLimiter {
  acquire(userId: string, limits: AskLimitConfig, runId: string, now?: number): Promise<AskLimitDecision>;
  release(userId: string, runId: string): Promise<void>;
  close?(): Promise<void>;
}

const RPM_WINDOW_MS = 60_000;
const MEMORY_SWEEP_THRESHOLD = 256;

/**
 * Bounded in-memory rate & concurrency limiter for unit tests and Redis fallback.
 * Periodically prunes idle user entries so the map never grows without bound.
 */
export class MemoryAskLimiter implements AskLimiter {
  private minute = new Map<string, number[]>();
  private active = new Map<string, Map<string, number>>();

  private sweep(now: number) {
    for (const [uid, stamps] of this.minute) {
      const kept = stamps.filter((at) => now - at < RPM_WINDOW_MS);
      if (kept.length) this.minute.set(uid, kept);
      else this.minute.delete(uid);
    }
    for (const [uid, leases] of this.active) {
      for (const [id, expiresAt] of leases) {
        if (expiresAt <= now) leases.delete(id);
      }
      if (!leases.size) this.active.delete(uid);
    }
  }

  async acquire(userId: string, limits: AskLimitConfig, runId: string, now = Date.now()): Promise<AskLimitDecision> {
    if (this.minute.size > MEMORY_SWEEP_THRESHOLD || this.active.size > MEMORY_SWEEP_THRESHOLD) {
      this.sweep(now);
    }
    const leases = this.active.get(userId);
    if (leases) {
      for (const [id, expiresAt] of leases) {
        if (expiresAt <= now) leases.delete(id);
      }
      if (!leases.size) this.active.delete(userId);
    }
    const currentActive = this.active.get(userId)?.size ?? 0;
    if (currentActive >= limits.concurrent) {
      return { ok: false, code: "ai_rate_limited", message: "Finish the current questions first", retryAfter: 5 };
    }
    const recent = (this.minute.get(userId) ?? []).filter((at) => now - at < RPM_WINDOW_MS);
    if (recent.length >= limits.perMinute) {
      const retryAfter = Math.max(1, Math.ceil((RPM_WINDOW_MS - (now - recent[0]!)) / 1000));
      this.minute.set(userId, recent);
      return { ok: false, code: "ai_rate_limited", message: "Too many questions, try again shortly", retryAfter };
    }
    recent.push(now);
    this.minute.set(userId, recent);
    let userLeases = this.active.get(userId);
    if (!userLeases) {
      userLeases = new Map();
      this.active.set(userId, userLeases);
    }
    userLeases.set(runId, now + limits.leaseMs);
    return { ok: true };
  }

  async release(userId: string, runId: string): Promise<void> {
    const leases = this.active.get(userId);
    if (!leases) return;
    leases.delete(runId);
    if (!leases.size) this.active.delete(userId);
  }
}

// Atomic Lua acquire:
// KEYS[1] = evumi:ask:active:{userId}, KEYS[2] = evumi:ask:rpm:{userId}
// ARGV[1] = nowMs, ARGV[2] = runId, ARGV[3] = concurrentLimit, ARGV[4] = leaseMs, ARGV[5] = perMinuteLimit
// Returns { 1, 0 } on success, { 0, retryAfterSeconds } on limit (1=concurrent, 2=rpm in code slot).
const ACQUIRE_LUA = `
local activeKey = KEYS[1]
local rpmKey = KEYS[2]
local now = tonumber(ARGV[1])
local runId = ARGV[2]
local maxConcurrent = tonumber(ARGV[3])
local leaseMs = tonumber(ARGV[4])
local maxPerMinute = tonumber(ARGV[5])

redis.call('ZREMRANGEBYSCORE', activeKey, '-inf', now)
if redis.call('ZCARD', activeKey) >= maxConcurrent then
  return {0, 1, 5}
end

local cutoff = now - 60000
redis.call('ZREMRANGEBYSCORE', rpmKey, '-inf', cutoff)
if redis.call('ZCARD', rpmKey) >= maxPerMinute then
  local oldest = redis.call('ZRANGE', rpmKey, 0, 0, 'WITHSCORES')
  local retry = 1
  if oldest[2] then
    retry = math.max(1, math.ceil((60000 - (now - tonumber(oldest[2]))) / 1000))
  end
  return {0, 2, retry}
end

redis.call('ZADD', activeKey, now + leaseMs, runId)
redis.call('PEXPIRE', activeKey, leaseMs + 10000)
redis.call('ZADD', rpmKey, now, runId)
redis.call('PEXPIRE', rpmKey, 65000)
return {1, 0, 0}
`;

const RELEASE_LUA = `
redis.call('ZREM', KEYS[1], ARGV[1])
if redis.call('ZCARD', KEYS[1]) == 0 then
  redis.call('DEL', KEYS[1])
end
return 1
`;

/**
 * Multi-node Redis sliding-window RPM + TTL-fenced active-run limiter.
 * Falls back transparently to a bounded in-memory limiter if Redis is transiently unreachable.
 */
export class RedisAskLimiter implements AskLimiter {
  private client: ReturnType<typeof redis>;
  private fallback = new MemoryAskLimiter();
  private redisOwnedRuns = new Set<string>();

  constructor(
    redisUrl: string,
    private log: (line: Record<string, unknown>) => void = (line) => console.warn(JSON.stringify(line)),
  ) {
    this.client = redis(redisUrl, false);
    this.client.on("error", () => {});
  }

  private activeKey(userId: string) {
    return `evumi:ask:active:${userId}`;
  }
  private rpmKey(userId: string) {
    return `evumi:ask:rpm:${userId}`;
  }

  async acquire(userId: string, limits: AskLimitConfig, runId: string, now = Date.now()): Promise<AskLimitDecision> {
    try {
      const result = (await this.client.eval(
        ACQUIRE_LUA,
        2,
        this.activeKey(userId),
        this.rpmKey(userId),
        String(now),
        runId,
        String(limits.concurrent),
        String(limits.leaseMs),
        String(limits.perMinute),
      )) as [number, number, number];
      if (result[0] === 1) {
        this.redisOwnedRuns.add(runId);
        return { ok: true };
      }
      const isConcurrent = result[1] === 1;
      return {
        ok: false,
        code: "ai_rate_limited",
        message: isConcurrent ? "Finish the current questions first" : "Too many questions, try again shortly",
        retryAfter: Math.max(1, Number(result[2] ?? 5)),
      };
    } catch (error) {
      this.log({ event: "ask_limiter_fallback", fault: queueFault(error) });
      return this.fallback.acquire(userId, limits, runId, now);
    }
  }

  async release(userId: string, runId: string): Promise<void> {
    if (this.redisOwnedRuns.delete(runId)) {
      try {
        await this.client.eval(RELEASE_LUA, 1, this.activeKey(userId), runId);
      } catch (error) {
        this.log({ event: "ask_limiter_release_fault", fault: queueFault(error) });
      }
      return;
    }
    await this.fallback.release(userId, runId);
  }

  async close(): Promise<void> {
    await this.client.quit().catch(() => {
      this.client.disconnect();
    });
  }
  abort() { this.client.disconnect(); }
}
