import { timingSafeEqual } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import { OwnershipConflict, OwnershipFile, validOwner, type Owner, type Ownership } from './ownership';
import { RuntimeCleanupError } from './runtime-cleanup';
import { restartOwner } from './restart-owner';

export interface OwnedRuntime {
  /** Must be reusable through a new factory invocation. No resources may be opened by the factory itself. */
  open(): Promise<void>;
  fetch(request: Request, peer: string | undefined): Response | Promise<Response>;
  /** Must also close partially opened resources after open() fails. */
  close(): Promise<void>;
}
export type HandoffOptions = {
  directory: string; port: number; hostname?: string; secret: string; compatibility: string;
  advertiseHost?: string; bootstrap?: boolean; requestTimeoutMs?: number; drainTimeoutMs?: number; maxWaitingRequests?: number;
  handoffTimeoutMs?: number;
  /** Ownership record poll while no handoff involves this instance. Assignments also wake the target directly. */
  idlePollMs?: number;
};
const controlPath = '/_evumi/handoff';
const authHeader = 'x-evumi-handoff-auth';
const peerHeader = 'x-evumi-handoff-peer';
const hopHeader = 'x-evumi-handoff-hop';
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/** Planned single-writer handoff. This is not a replica election or database replication protocol. */
export function serveWithHandoff(options: HandoffOptions, factory: () => OwnedRuntime) {
  if (options.secret.length < 32) throw new Error('Handoff requires an internal secret of at least 32 characters');
  const lease = new OwnershipFile(options.directory);
  let runtime: OwnedRuntime | undefined;
  let active = 0;
  let waiting = 0;
  const maxWaiting = options.maxWaitingRequests ?? 1024;
  if (!Number.isSafeInteger(maxWaiting) || maxWaiting < 1) throw new Error('Invalid handoff waiting request limit');
  let served = false;
  let stopping = false;
  let closing = false;
  let shutdownRequested = false;
  let transitioning = false;
  let attemptedGeneration = 0;
  let activation: Promise<void> | undefined;
  let failure: Error | undefined;
  const identity = restartOwner(options.directory);
  const mine: Owner = { id: identity.id, url: '', compatibility: options.compatibility };
  function authorized(request: Request) {
    const got = Buffer.from(request.headers.get(authHeader) || '');
    const want = Buffer.from(options.secret);
    return got.length === want.length && timingSafeEqual(got, want);
  }
  async function waitFor(predicate: () => boolean, timeout: number) {
    const deadline = Date.now() + timeout;
    while (!predicate()) {
      if (Date.now() >= deadline) throw new Error('Handoff wait exceeded deadline');
      await delay(10);
    }
  }
  /** Liveness only: activation still requires the ownership CAS and the database's own exclusive lock. */
  function poll() {
    try { const state = lease.read(); if (state?.phase === 'opening' && state.owner?.id === mine.id && state.owner.compatibility === mine.compatibility) void activate(state); }
    catch { failure = new Error('Ownership record unavailable'); }
  }
  /** Best effort: a lost wake is recovered by the idle poll. */
  function wake(owner: Owner) {
    void fetch(new URL('/_evumi/wake', owner.url), { method: 'POST', headers: { [authHeader]: options.secret }, redirect: 'error', signal: AbortSignal.timeout(1000) })
      .then(response => response.body?.cancel(), () => {});
  }
  function fence(state: Ownership) {
    failure = new Error('Candidate cleanup failed; operator fencing required');
    // Advertise a failed handoff to every forwarding instance without granting a writer.
    try { lease.change(state, { phase: 'fenced', owner: state.owner }); }
    catch { failure = new Error('Ownership recovery requires operator inspection'); }
  }
  async function activate(state: Ownership) {
    if (attemptedGeneration === state.generation || runtime || activation || closing || stopping) return;
    attemptedGeneration = state.generation;
    activation = (async () => {
      let next: OwnedRuntime | undefined;
      try {
        next = factory();
        await next.open();
        // The durable record must still name us; a failed CAS never enables serving.
        lease.change(state, { phase: 'active', owner: mine, ...(state.previous ? { previous: state.previous } : {}) });
        runtime = next;
        served = true;
        failure = undefined;
      } catch (error) {
        failure = new Error('Candidate activation failed');
        // Never return ownership until every resource from a partial open is closed.
        try { await next?.close(); }
        catch { fence(state); return; }
        if (error instanceof RuntimeCleanupError) {
          fence(state);
          return;
        }
        if (state.previous) {
          try { lease.change(state, { phase: 'opening', owner: state.previous }); wake(state.previous); }
          catch { failure = new Error('Ownership recovery requires operator inspection'); }
        }
      }
    })().finally(() => { activation = undefined; });
    await activation;
  }
  async function transfer(candidate: Owner) {
    const before = lease.read();
    if (transitioning || shutdownRequested || closing || stopping || !runtime || before?.phase !== 'active' || before.owner?.id !== mine.id) return new Response('Owner unavailable', { status: 409 });
    if (candidate.compatibility !== mine.compatibility || candidate.id === mine.id) return new Response('Incompatible candidate', { status: 409 });
    transitioning = true;
    let draining: Ownership;
    try { draining = lease.change(before, { phase: 'draining', owner: mine }); }
    catch { transitioning = false; return new Response('Ownership conflict', { status: 409 }); }
    try {
      try { await waitFor(() => active === 0, options.drainTimeoutMs ?? 10_000); }
      catch {
        lease.change(draining, { phase: 'active', owner: mine });
        return new Response('Drain deadline exceeded; old version retained', { status: 409 });
      }
      // HTTP stays listening. New requests wait while existing operations/workers finish.
      await runtime.close();
      runtime = undefined;
      lease.change(draining, { phase: 'opening', owner: candidate, previous: mine });
      return new Response('Ownership released');
    } catch {
      fence(draining);
      failure = new Error('Owner close or handoff failed; operator inspection required');
      return new Response('Handoff failed', { status: 503 });
    } finally { transitioning = false; }
  }
  async function isReady() {
    // Forwarding a health request cannot admit an instance that never opened its runtime.
    if (!served || failure || shutdownRequested || closing || stopping) return false;
    const deadline = Date.now() + 1000;
    while (Date.now() < deadline) {
      let state: Ownership | null;
      try { state = lease.read(); } catch { return false; }
      if (!state?.owner || state.phase === 'fenced' || state.phase === 'vacant') return false;
      if (state.phase === 'active') {
        if (state.owner.id === mine.id) return !!runtime && !transitioning;
        try {
          const response = await fetch(new URL('/_evumi/owner', state.owner.url), {
            headers: { [authHeader]: options.secret }, redirect: 'error',
            signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())),
          });
          if (response.ok) {
            const identity = await response.json();
            const current = lease.read();
            if (current?.generation === state.generation)
              return identity?.id === state.owner.id && identity?.compatibility === mine.compatibility;
          } else {
            await response.body?.cancel();
            if (lease.read()?.generation === state.generation) return false;
          }
        } catch { return false; }
      }
      // Brief planned transitions may finish during the probe; never elect a writer here.
      await delay(10);
    }
    return false;
  }
  async function handle(request: Request, peer: string | undefined): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/_evumi/owner') {
      if (!authorized(request)) return new Response('Not found', { status: 404 });
      const state = lease.read();
      return runtime && !failure && !shutdownRequested && !closing && !stopping && !transitioning && state?.phase === 'active' && state.owner?.id === mine.id
        ? Response.json({ id: mine.id, compatibility: mine.compatibility })
        : new Response('unavailable', { status: 503 });
    }
    if (url.pathname === '/_evumi/wake') {
      if (!authorized(request)) return new Response('Not found', { status: 404 });
      poll();
      return new Response(null, { status: 204 });
    }
    if (url.pathname === '/_evumi/standby') {
      if (!authorized(request)) return new Response('Not found', { status: 404 });
      const state = lease.read();
      const available = served && !runtime && !activation && !failure && !shutdownRequested && !closing && !stopping && state?.previous?.id === mine.id;
      return available ? Response.json({ id: mine.id, compatibility: mine.compatibility }) : new Response('unavailable', { status: 409 });
    }
    if (url.pathname === controlPath) {
      if (!authorized(request)) return new Response('Not found', { status: 404 });
      if (request.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      const reader = request.body?.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      if (reader) {
        try {
          while (true) {
            const part = await reader.read();
            if (part.done) break;
            size += part.value.byteLength;
            // Drain framing without retaining oversized bodies. Rejecting before
            // Bun consumes chunk framing can corrupt a reused Linux connection.
            if (size <= 4096) chunks.push(part.value);
          }
        } finally { reader.releaseLock(); }
      }
      if (size > 4096) return new Response('Too large', { status: 413, headers: { connection: 'close' } });
      const body = Buffer.concat(chunks).toString('utf8');
      let candidate: unknown;
      try { candidate = JSON.parse(body); } catch { return new Response('Invalid candidate', { status: 400 }); }
      // Only the directly connected candidate can receive ownership, never a supplied arbitrary host.
      if (!validOwner(candidate) || new URL(candidate.url).hostname !== peer?.replace(/^::ffff:/, '')) return new Response('Invalid candidate', { status: 400 });
      return transfer(candidate);
    }
    if (url.pathname === '/_evumi/ready' || url.pathname === '/health/ready') {
      const ready = await isReady();
      if (!ready || url.pathname === '/_evumi/ready')
        return new Response(ready ? 'ok' : 'not ready', { status: ready ? 200 : 503, headers: { 'cache-control': 'no-store' } });
    }
    const deadline = Date.now() + (options.requestTimeoutMs ?? 20_000);
    let queued = false;
    const leaveQueue = () => { if (queued) { waiting--; queued = false; } };
    try {
    while (!stopping && !request.signal.aborted && Date.now() < deadline) {
      const state = lease.read();
      if (state?.phase === 'fenced') return new Response('Owner requires operator recovery', { status: 503 });
      if (state?.phase === 'active' && state.owner) {
        leaveQueue();
        if (state.owner.id === mine.id && runtime && !transitioning) {
          active++;
          let released = false;
          const release = () => { if (!released) { released = true; active--; } };
          // Keep Bun's native request body: wrapping it again before Better Auth can stall
          // streamed POST bodies. These transport-only headers never reach application code.
          const headers = request.headers;
          const originalPeer = authorized(request) ? headers.get(peerHeader) || peer : peer;
          headers.delete(authHeader); headers.delete(peerHeader); headers.delete(hopHeader);
          try {
            const response = await runtime.fetch(request, originalPeer);
            if (!response.body) { release(); return response; }
            if (request.method === 'HEAD' || request.signal.aborted) {
              // Bun may discard HEAD or disconnected responses without consuming them.
              // Wait for runtime.fetch and body cleanup before allowing DB ownership to move.
              await response.body.cancel();
              release();
              return new Response(null, response);
            }
            const reader = response.body.getReader();
            let cancellation: Promise<void> | undefined;
            const finish = () => {
              request.signal.removeEventListener('abort', onAbort);
              release();
            };
            const cancel = (reason: unknown) => cancellation ??= Promise.resolve()
              .then(() => reader.cancel(reason)).finally(finish);
            const onAbort = () => { void cancel(request.signal.reason).catch(() => {}); };
            request.signal.addEventListener('abort', onAbort, { once: true });
            if (request.signal.aborted) onAbort();
            return new Response(new ReadableStream({
              async pull(controller) {
                try {
                  const value = await reader.read();
                  // cancel() resolves pending reads before asynchronous source cleanup.
                  // Keep ownership until that cleanup has actually settled.
                  if (cancellation) await cancellation;
                  if (value.done) { finish(); controller.close(); }
                  else controller.enqueue(value.value);
                } catch (error) { finish(); controller.error(error); }
              },
              cancel,
            }), response);
          } catch (error) { release(); throw error; }
        }
        if (state.owner.id !== mine.id) {
          const hops = authorized(request) ? Number(request.headers.get(hopHeader) || 0) : 0;
          if (!Number.isInteger(hops) || hops >= 3) return new Response('Handoff forwarding limit', { status: 503 });
          const headers = new Headers(request.headers);
          headers.set(authHeader, options.secret);
          headers.set(peerHeader, authorized(request) ? request.headers.get(peerHeader) || peer || '' : peer || '');
          headers.set(hopHeader, String(hops + 1));
          // No mutation retries: an ambiguous response is never replayed against another owner.
          try {
            return await fetch(new URL(url.pathname + url.search, state.owner.url), { method: request.method, headers,
              body: request.body, redirect: 'manual', signal: AbortSignal.any([request.signal, AbortSignal.timeout(Math.max(1, deadline - Date.now()))]),
            });
          } catch { return new Response('Owner unavailable', { status: 503 }); }
        }
      }
      if (!queued) {
        if (waiting >= maxWaiting) return new Response('Handoff waiting capacity exceeded', { status: 503 });
        waiting++; queued = true;
      }
      await delay(10);
    }
    return new Response('Handoff request deadline exceeded', { status: 503 });
    } finally { leaveQueue(); }
  }
  const server = Bun.serve({ port: options.port, hostname: options.hostname ?? '0.0.0.0', idleTimeout: 60, maxRequestBodySize: 512 * 1024 * 1024,
    fetch: (request, server) => handle(request, server.requestIP(request)?.address),
    error: () => new Response('Service operation failed', { status: 500 }),
  });
  const addresses = Object.values(networkInterfaces()).flat().filter(i => i && !i.internal && i.family === 'IPv4');
  const host = options.advertiseHost ?? (addresses.length === 1 ? addresses[0]!.address : undefined);
  if (!host) { server.stop(true); throw new Error('Set BERTH_INSTANCE_HOST or EVUMI_HANDOFF_HOST to the private container address'); }
  mine.url = `http://${host}:${server.port}/`;
  if (!validOwner(mine)) { server.stop(true); throw new Error('Invalid handoff address or compatibility identifier'); }
  if (identity.canRecover) {
    const assigned = lease.read();
    if (assigned?.owner?.id === mine.id && assigned.owner.compatibility === mine.compatibility) {
      const recovered = lease.recoverOwnProcess(mine);
      if (recovered) void activate(recovered);
    }
  }
  const idlePollMs = options.idlePollMs ?? 1000;
  if (!Number.isSafeInteger(idlePollMs) || idlePollMs < 1) throw new Error('Invalid handoff idle poll interval');
  const timer = setInterval(poll, idlePollMs);
  const ready = (async () => {
    const deadline = Date.now() + (options.handoffTimeoutMs ?? 60_000);
    while (!shutdownRequested && !closing && !stopping && Date.now() < deadline) {
      if (failure) throw failure;
      // A later candidate may already have taken over after our successful activation.
      if (served) return;
      // Admission polls quickly; the owner assigns this instance in the transfer response.
      poll();
      if (failure) throw failure;
      if (served) return;
      const state = lease.read();
      if (!state && !options.bootstrap) throw new Error('First handoff deployment requires explicit offline bootstrap');
      if (state?.phase === 'fenced') throw new Error('Owner requires operator recovery');
      if (state?.owner && state.owner.compatibility !== mine.compatibility) throw new Error('Existing owner is not ready or compatible');
      if (!state || state.phase === 'vacant') {
        try { await activate(lease.change(state, { phase: 'opening', owner: mine })); }
        catch (error) { if (!(error instanceof OwnershipConflict)) throw error; }
      } else if (state.phase === 'active' && state.owner && state.owner.id !== mine.id) {
        const response = await fetch(new URL(controlPath, state.owner.url), {
          method: 'POST', headers: { [authHeader]: options.secret, 'content-type': 'application/json' },
          body: JSON.stringify(mine), redirect: 'error', signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())),
        });
        const reason = await response.text();
        if (!response.ok && !(response.status === 409 && ['Owner unavailable', 'Ownership conflict'].includes(reason)))
          throw new Error('Existing owner refused handoff');
      }
      // Contenders wait for the current transfer. A timeout never steals its ownership.
      await delay(20);
    }
    throw new Error('Existing owner is not ready or compatible before handoff deadline');
  })().catch(error => {
    failure ??= new Error('Instance did not complete ownership admission');
    throw error;
  });
  // Rejections remain available to the caller without becoming an unhandled rejection.
  void ready.catch(() => {});
  let shutdown: Promise<void> | undefined;
  function close() { return shutdown ??= stop(); }
  async function stop() {
    if (stopping || closing) return;
    shutdownRequested = true;
    // An already accepted request can assign ownership after shutdown was requested.
    // Settle admission while activation still runs, then return its resources safely.
    await ready.catch(() => {});
    await waitFor(() => !transitioning, options.requestTimeoutMs ?? 20_000);
    const assigned = lease.read();
    if (assigned?.phase === 'opening' && assigned.owner?.id === mine.id) await activate(assigned);
    await activation;
    closing = true; clearInterval(timer);
    if (runtime) {
      const state = lease.read();
      if (state?.owner?.id !== mine.id) throw new Error('Unexpected ownership; operator fencing required');
      let previous: Owner | undefined;
      if (state.previous) {
        try {
          const response = await fetch(new URL('/_evumi/standby', state.previous.url), {
            headers: { [authHeader]: options.secret }, signal: AbortSignal.timeout(1000),
          });
          if (response.ok) {
            const identity = await response.json();
            if (identity?.id === state.previous.id && identity?.compatibility === mine.compatibility) previous = state.previous;
          } else await response.body?.cancel();
        } catch { /* A retired previous version cannot be a rollback target. */ }
      }
      const draining = lease.change(state, { phase: 'draining', owner: mine, ...(previous ? { previous } : {}) });
      await waitFor(() => active === 0, options.drainTimeoutMs ?? 10_000);
      try { await runtime.close(); } catch (error) { fence(draining); throw error; }
      runtime = undefined;
      if (previous) {
        lease.change(draining, { phase: 'opening', owner: previous });
        wake(previous);
        await waitFor(() => { const current = lease.read(); return current?.phase === 'active' && current.owner?.id === previous.id; }, options.requestTimeoutMs ?? 20_000);
      } else {
        lease.change(draining, { phase: 'vacant', owner: null });
      }
    }
    // Keep already accepted requests alive while the HTTP server drains. They may
    // have arrived through the previous owner's forwarding connection before the
    // ownership record changed and must finish against the restored owner.
    await server.stop();
    stopping = true;
  }
  return { server, ready, close, owner: mine };
}
