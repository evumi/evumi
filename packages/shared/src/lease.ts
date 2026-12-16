import { timingSafeEqual } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import { validOwner, type Owner } from './ownership';
import type { OwnedRuntime } from './handoff';
import {
  proxyFetchInit,
  proxyResponse,
  serverIdleTimeoutSeconds,
  stripHopByHopHeaders,
  validServerIdleTimeoutSeconds,
} from './http-server';

/** The part of an ioredis client the lease needs. */
export interface LeaseRedis {
  eval(script: string, numKeys: number, ...args: (string | number)[]): Promise<unknown>;
}
export type LeaseHolder = Owner & { generation: number };

// The generation counter is never reset, so a later holder always carries a larger token.
// The second value is 1 when the previous generation released the lease on a planned stop.
const acquireScript = `
if redis.call('EXISTS', KEYS[1]) == 1 then return {redis.call('GET', KEYS[1]), 0} end
local holder = cjson.decode(ARGV[1])
holder.generation = redis.call('INCR', KEYS[2])
holder.token = ARGV[3]
local value = cjson.encode(holder)
redis.call('SET', KEYS[1], value, 'PX', ARGV[2])
local clean = 0
local previous = redis.call('GET', KEYS[3])
if previous and tonumber(previous) == holder.generation - 1 then clean = 1 end
return {value, clean}`;
const renewScript = `
local value = redis.call('GET', KEYS[1])
if not value or cjson.decode(value).token ~= ARGV[1] then return 0 end
redis.call('PEXPIRE', KEYS[1], ARGV[2])
return 1`;
const releaseScript = `
local value = redis.call('GET', KEYS[1])
if not value or cjson.decode(value).token ~= ARGV[1] then return 0 end
redis.call('DEL', KEYS[1])
if ARGV[2] == '1' then redis.call('SET', KEYS[2], cjson.decode(value).generation) end
return 1`;
const readScript = `return redis.call('GET', KEYS[1])`;
// Raises the generation counter (never lowers it), after Redis lost or rolled back its value.
const advanceScript = `
local current = tonumber(redis.call('GET', KEYS[1]) or '0')
if current < tonumber(ARGV[1]) then redis.call('SET', KEYS[1], ARGV[1]) end
return 1`;

/** Thrown by a runtime whose durable state belongs to a later generation than its holding. */
export class GenerationBehind extends Error {
  constructor(readonly minimum: number) { super(`Durable state belongs to lease generation ${minimum}`); }
}

/**
 * Single-writer lease with expiry. Unlike OwnershipFile it needs no shared filesystem and a crashed
 * holder is replaced once its lease expires. The holder fences itself well before that point.
 */
export class RedisLease {
  private readonly key: string;
  private readonly counter: string;
  private readonly released: string;
  private readonly token = crypto.randomUUID();
  constructor(private readonly redis: LeaseRedis, name: string, readonly ttlMs: number) {
    if (!/^[a-z0-9-]{1,40}$/.test(name)) throw new Error('Invalid lease name');
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 3000) throw new Error('Lease TTL must be at least 3 seconds');
    this.key = `evumi:lease:${name}`;
    this.counter = `evumi:lease:${name}:generation`;
    this.released = `evumi:lease:${name}:released`;
  }
  /** The current holder; null when vacant. Never exposes the holder's token. */
  async read(): Promise<LeaseHolder | null> {
    return parse(await this.redis.eval(readScript, 1, this.key));
  }
  /** Returns this instance's holding when acquired, otherwise the existing holder. */
  async acquire(owner: Owner): Promise<{ acquired: boolean; holder: LeaseHolder | null; clean: boolean }> {
    const reply = await this.redis.eval(acquireScript, 3, this.key, this.counter, this.released, JSON.stringify(owner), this.ttlMs, this.token);
    const [raw, clean] = Array.isArray(reply) ? reply : [reply, 0];
    const holder = parse(raw);
    return { acquired: tokenOf(raw) === this.token, holder, clean: Number(clean) === 1 };
  }
  async renew() { return await this.redis.eval(renewScript, 1, this.key, this.token, this.ttlMs) === 1; }
  /** `planned` tells the next holder this one stopped writing, so it need not wait out a fence. */
  async release(planned = false) { return await this.redis.eval(releaseScript, 2, this.key, this.released, this.token, planned ? '1' : '0') === 1; }
  async reserveGeneration(): Promise<number> {
    const value = await this.redis.eval(`if redis.call('EXISTS', KEYS[1]) == 1 then return 0 end
return redis.call('INCR', KEYS[2])`, 2, this.key, this.counter);
    const generation = Number(value);
    if (!Number.isSafeInteger(generation) || generation < 1) throw new Error('A lease holder already exists');
    return generation;
  }
  /** The next holder gets a generation above minimum. */
  async advance(minimum: number) { await this.redis.eval(advanceScript, 1, this.counter, minimum); }
}
function tokenOf(raw: unknown) {
  if (typeof raw !== 'string') return undefined;
  try { return (JSON.parse(raw) as { token?: string }).token; } catch { return undefined; }
}
function parse(raw: unknown): LeaseHolder | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'string') throw new Error('Invalid lease record');
  const { token: _token, ...value } = JSON.parse(raw) as LeaseHolder & { token?: string };
  if (!validOwner(value) || !Number.isSafeInteger(value.generation) || value.generation < 1) throw new Error('Invalid lease record');
  return value;
}

export interface LeasedRuntime extends OwnedRuntime {
  /**
   * Called before open() with this holding's generation, the fencing token for durable storage.
   * `holds` turns false once this instance may no longer write; check it before publishing state.
   */
  prepare?(generation: number, holds: () => boolean): void;
}
export type LeaseServeOptions = {
  redis: LeaseRedis; name: string; port: number; hostname?: string; secret: string; compatibility: string;
  advertiseHost?: string; advertisePort?: number; ttlMs?: number; requestTimeoutMs?: number; drainTimeoutMs?: number; maxWaitingRequests?: number;
  idleTimeout?: number;
  /** Requests every instance answers itself, holder or not (public event intake). */
  local?: { matches(request: Request): boolean; fetch(request: Request, peer: string | undefined): Response | Promise<Response>; ready(): Promise<boolean> };
  /** A holder that cannot renew stops serving and calls this; the default exits so the platform restarts it. */
  onFenced?: () => void;
  /** A staged migration target cannot elect a writer before the source commits. */
  canAcquire?: () => Promise<boolean>;
  /** Consumes a durable, one-use proof that the volume source finished closing. */
  initialAdmission?: () => Promise<boolean>;
};
const authHeader = 'x-evumi-handoff-auth';
const peerHeader = 'x-evumi-handoff-peer';
const hopHeader = 'x-evumi-handoff-hop';
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/**
 * Serves one writer chosen by RedisLease and forwards every other request to it. Any instance may
 * take over after the holder stops renewing; durable state must therefore live outside the instance
 * (Litestream replica, object storage) and be fenced by the generation passed to prepare().
 */
export function serveWithLease(options: LeaseServeOptions, factory: () => LeasedRuntime) {
  if (options.secret.length < 32) throw new Error('Lease forwarding requires an internal secret of at least 32 characters');
  const idleTimeout = options.idleTimeout !== undefined ? validServerIdleTimeoutSeconds(options.idleTimeout) : serverIdleTimeoutSeconds();
  const ttl = options.ttlMs ?? 15_000;
  const lease = new RedisLease(options.redis, options.name, ttl);
  const maxWaiting = options.maxWaitingRequests ?? 1024;
  const requestTimeout = options.requestTimeoutMs ?? 20_000;
  let runtime: LeasedRuntime | undefined;
  let holding: LeaseHolder | undefined;
  let known: LeaseHolder | null = null;
  let observedHolder = false;
  let renewedAt = 0;
  let fenced = false;
  let stopping = false;
  let opening: Promise<void> | undefined;
  let active = 0;
  let waiting = 0;
  const mine: Owner = { id: crypto.randomUUID(), url: '', compatibility: options.compatibility };

  function authorized(request: Request) {
    const got = Buffer.from(request.headers.get(authHeader) || '');
    const want = Buffer.from(options.secret);
    return got.length === want.length && timingSafeEqual(got, want);
  }
  let closing: Promise<void> | undefined;
  // Shared by fence() and stop(), which may both run during a shutdown.
  function closeRuntime() {
    const current = runtime;
    runtime = undefined;
    if (current) closing = current.close();
    return closing ?? Promise.resolve();
  }
  function fence() {
    if (fenced) return;
    fenced = true;
    console.error('Evumi lease lost; this instance stops writing and exits');
    const closing = closeRuntime().catch(() => {});
    // Bounded by what is left of the lease (fencing starts at half the TTL), so the final replica
    // sync usually completes; a later holder fences storage by generation in any case.
    void Promise.race([closing, delay(Math.max(2000, ttl / 2 - 1000))]).finally(() => (options.onFenced ?? (() => process.exit(1)))());
  }
  const stale = () => !!holding && Date.now() - renewedAt > ttl / 2;
  const holds = () => !!holding && !fenced && !stale();
  // A holder that loses Redis stops writing within half the TTL plus one tick. Unless the previous
  // generation released on a planned stop, the next one waits that long: a Redis failover can drop
  // the lease record while its holder is still running.
  const settleMs = Math.ceil(ttl / 2 + ttl / 5 + 1000);
  // A Redis call on a half-open connection may never settle: give up well within the fence window.
  const bounded = <T>(call: Promise<T>) => Promise.race([call, delay(Math.floor(ttl / 5)).then(() => { throw new Error('Redis call timed out'); })]);
  let ticking = false;
  async function tick() {
    // A stopping holder keeps renewing until it releases, so nobody opens under its drain.
    if (fenced) return;
    // Checked before anything else, so a renewal that hangs cannot keep a stale holder serving.
    if (stale()) return fence();
    if (ticking) return;
    ticking = true;
    try {
      if (holding) {
        if (await bounded(lease.renew())) renewedAt = Date.now();
        else return fence();
      } else if (!opening && !stopping) {
        if (options.canAcquire && !await bounded(options.canAcquire())) return;
        const result = await bounded(lease.acquire(mine));
        known = result.holder;
        if (known) observedHolder = true;
        if (result.acquired && result.holder) {
          holding = result.holder;
          renewedAt = Date.now();
          const generation = result.holder.generation;
          opening = (async () => {
            // Consume the proof even on a clean acquisition, so a later Redis rollback
            // cannot use an untouched proof to skip fencing an existing holder.
            const initial = options.initialAdmission
              ? await bounded(options.initialAdmission()).catch(() => false) : false;
            if (!result.clean && !initial) await delay(settleMs);
            await open(generation);
          })().finally(() => { opening = undefined; });
        }
      }
    } catch {
      // Redis unreachable: a holder keeps serving only within half its TTL.
    } finally { ticking = false; }
    if (stale()) fence();
  }
  async function open(generation: number) {
    if (!holds() || stopping) return;
    const next = factory();
    try {
      next.prepare?.(generation, holds);
      await next.open();
      if (fenced || stopping || !holding) { await next.close(); return; }
      runtime = next;
      console.log(`Evumi lease ${options.name} acquired (generation ${generation})`);
    } catch (error) {
      try { await next.close(); } catch { /* already failed */ }
      console.error('Evumi lease holder failed to open; releasing');
      // The counter is behind the durable state (Redis lost or rolled back its value): skip ahead.
      if (error instanceof GenerationBehind) await bounded(lease.advance(error.minimum)).catch(() => {});
      holding = undefined;
      await bounded(lease.release()).catch(() => {});
      // Back off so another instance can try; a persistent failure is visible as no ready holder.
      await delay(ttl / 3);
    }
  }
  async function forward(request: Request, url: URL, peer: string | undefined, target: Owner, deadline: number) {
    const hops = authorized(request) ? Number(request.headers.get(hopHeader) || 0) : 0;
    if (!Number.isInteger(hops) || hops >= 3) return new Response('Lease forwarding limit', { status: 503 });
    const headers = stripHopByHopHeaders(new Headers(request.headers));
    headers.set(authHeader, options.secret);
    headers.set(peerHeader, authorized(request) && request.headers.has(peerHeader) ? request.headers.get(peerHeader)! : peer || '');
    headers.set(hopHeader, String(hops + 1));
    // No retries: an ambiguous mutation is never replayed against another holder.
    try {
      const response = await fetch(new URL(url.pathname + url.search, target.url), proxyFetchInit({ method: request.method, headers, body: request.body,
        redirect: 'manual', signal: AbortSignal.any([request.signal, AbortSignal.timeout(Math.max(1, deadline - Date.now()))]) }));
      return proxyResponse(request.method, response);
    } catch { return new Response('Owner unavailable', { status: 503 }); }
  }
  async function serveHere(request: Request, peer: string | undefined) {
    active++;
    let released = false;
    const release = () => { if (!released) { released = true; active--; } };
    try {
      // A relayed request names its client-facing peer (empty when unknown), never the sibling's address.
      const originalPeer = authorized(request) && request.headers.has(peerHeader) ? request.headers.get(peerHeader) || undefined : peer;
      request.headers.delete(authHeader); request.headers.delete(peerHeader); request.headers.delete(hopHeader);
      const response = await runtime!.fetch(request, originalPeer);
      if (!response.body) { release(); return response; }
      if (request.method === 'HEAD') { await response.body.cancel(); release(); return new Response(null, response); }
      // Count the request until its body is consumed, so close() never runs under a reading response.
      const reader = response.body.getReader();
      return new Response(new ReadableStream({
        async pull(controller) {
          try {
            const part = await reader.read();
            if (part.done) { release(); controller.close(); } else controller.enqueue(part.value);
          } catch (error) { release(); controller.error(error); }
        },
        async cancel(reason) { try { await reader.cancel(reason); } finally { release(); } },
      }), response);
    } catch (error) { release(); throw error; }
  }
  async function ready() {
    if (fenced || stopping) return false;
    if (holding) return !!runtime;
    // A replica is useful once a holder exists, or for intake on its own.
    return observedHolder || (options.local ? await options.local.ready() : false);
  }
  async function ownerReady() {
    if (holding) return !!runtime && holds() && !stopping;
    const holder = known;
    if (!holder || holder.id === mine.id || fenced || stopping) return false;
    try {
      const response = await fetch(new URL('/_evumi/owner', holder.url), {
        headers: { [authHeader]: options.secret, 'x-evumi-require-holder': '1' },
        redirect: 'error', signal: AbortSignal.timeout(1000),
      });
      const identity = response.ok ? await response.json() : undefined;
      await response.body?.cancel().catch(() => {});
      return identity?.id === holder.id && identity?.compatibility === mine.compatibility && identity?.ready === true;
    } catch { return false; }
  }
  async function handle(request: Request, peer: string | undefined): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/_evumi/owner') {
      if (!authorized(request)) return new Response('Not found', { status: 404 });
      const confirmed = request.headers.get('x-evumi-require-holder') === '1'
        ? !!runtime && holds() && !stopping : await ownerReady();
      return Response.json({ ...mine, ready: confirmed }, { headers: { 'cache-control': 'no-store' } });
    }
    if (url.pathname === '/_evumi/ready') {
      const ok = await ready();
      return new Response(ok ? 'ok' : 'not ready', { status: ok ? 200 : 503, headers: { 'cache-control': 'no-store' } });
    }
    if (stale()) fence();
    if (fenced) return new Response('Instance fenced', { status: 503 });
    // The holder answers intake from its own database, as a single instance always did.
    if (options.local?.matches(request) && !(holding && runtime)) return options.local.fetch(request, peer);
    const deadline = Date.now() + requestTimeout;
    let queued = false;
    try {
      while (!stopping && !request.signal.aborted && Date.now() < deadline && !fenced) {
        if (holding && runtime) return await serveHere(request, peer);
        if (!holding && known && known.id !== mine.id) return await forward(request, url, peer, known, deadline);
        if (!queued) {
          if (waiting >= maxWaiting) return new Response('Waiting capacity exceeded', { status: 503 });
          waiting++; queued = true;
        }
        await delay(25);
        if (!holding) known = await lease.read().catch(() => known);
      }
      return new Response('Owner unavailable; retry later', { status: 503, headers: { 'retry-after': '1' } });
    } finally { if (queued) waiting--; }
  }

  const server = Bun.serve({ port: options.port, hostname: options.hostname ?? '0.0.0.0', idleTimeout, maxRequestBodySize: 512 * 1024 * 1024,
    fetch: (request, server) => handle(request, server.requestIP(request)?.address),
    error: () => new Response('Service operation failed', { status: 500 }),
  });
  const addresses = Object.values(networkInterfaces()).flat().filter(i => i && !i.internal && i.family === 'IPv4');
  const host = options.advertiseHost ?? (addresses.length === 1 ? addresses[0]!.address : undefined);
  if (!host) { server.stop(true); throw new Error('Set BERTH_INSTANCE_HOST or EVUMI_HANDOFF_HOST to the private container address'); }
  mine.url = `http://${host}:${options.advertisePort ?? server.port}/`;
  if (!validOwner(mine)) { server.stop(true); throw new Error('Invalid lease address or compatibility identifier'); }
  const timer = setInterval(() => { void tick(); }, Math.max(250, Math.floor(ttl / 5)));
  void tick();

  let shutdown: Promise<void> | undefined;
  async function stop() {
    stopping = true;
    // Renewal continues (see tick) until the release below.
    await opening;
    const deadline = Date.now() + (options.drainTimeoutMs ?? 10_000);
    while (active > 0 && Date.now() < deadline) await delay(10);
    try {
      // The runtime flushes its replica before the lease becomes free for the next holder.
      await closeRuntime();
      if (holding && !fenced) await bounded(lease.release(true)).catch(() => {});
    } finally {
      clearInterval(timer);
      holding = undefined;
    }
    await server.stop();
  }
  return {
    server, owner: mine, lease,
    holding: () => (holding && runtime ? holding : undefined),
    /** The holder this instance last saw, itself included; undefined while none is known. */
    holder: (): LeaseHolder | undefined => (holding ? { ...mine, generation: holding.generation } : known ?? undefined),
    close: () => shutdown ??= stop(),
  };
}
