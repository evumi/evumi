import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import { OwnershipConflict, OwnershipFile, validOwner, sameOwner, type Owner, type Ownership } from './ownership';
import { controlSource, namesSource, type HostResolver } from './candidate-peer';
import { OpenFailure, RuntimeCleanupError } from './runtime-cleanup';
import { restartOwner, type RestartIdentity } from './restart-owner';
import { DEFAULT_SHUTDOWN_GRACE_MS } from './shutdown';
import { CutoverFile, cutoverAuthorized, cutoverCommand, validCutoverID, type CutoverOptions } from './cutover';
import {
  proxyFetchInit,
  proxyResponse,
  serverIdleTimeoutSeconds,
  stripHopByHopHeaders,
  validServerIdleTimeoutSeconds,
} from './http-server';

export interface OwnedRuntime {
  /** Must be reusable through a new factory invocation. No resources may be opened by the factory itself. */
  open(): Promise<void>;
  fetch(request: Request, peer: string | undefined): Response | Promise<Response>;
  /**
   * Must also close partially opened resources after open() fails. Once `signal` fires, give up on
   * queues and other remote work, never on the database: resolving means the database is closed.
   */
  close(signal?: AbortSignal): Promise<void>;
  /** Prepare a remote replica while the current writer continues serving. */
  prepareCutover?(): Promise<void>;
  cutoverMetadata?(): Promise<unknown>;
  /** Stop background writers, retaining read-only migration transport until close(). */
  quiesce?(): Promise<void>;
  cutoverRequest?(request: Request): Response | undefined | Promise<Response | undefined>;
}
export type HandoffOptions = {
  directory: string; port: number; hostname?: string; secret: string; compatibility: string;
  advertiseHost?: string; advertisePort?: number; bootstrap?: boolean; requestTimeoutMs?: number; drainTimeoutMs?: number; maxWaitingRequests?: number;
  idleTimeout?: number;
  handoffTimeoutMs?: number;
  /** Time from close() to a finished shutdown. Requests and queues get a share; closing the database is never cut short. */
  shutdownGraceMs?: number;
  /** How long a planned handoff waits for queues before it closes the database without them. */
  closeTimeoutMs?: number;
  /** This process's restart identity; its container's own by default. */
  identity?: RestartIdentity;
  /** Ownership record poll while no handoff involves this instance. Assignments also wake the target directly. */
  idlePollMs?: number;
  cutover?: CutoverOptions;
  /** Resolves a candidate's per-instance alias; the system resolver by default. */
  resolveHost?: HostResolver;
  /** Whether a candidate still answers before the database closes for it; asks it over HTTP by default. */
  candidateAnswers?: (candidate: Owner) => Promise<boolean>;
  /** Stage durations of a handoff, one line each. Never request data, addresses or credentials. */
  log?: (line: string) => void;
};
const controlPath = '/_evumi/handoff';
const authHeader = 'x-evumi-handoff-auth';
const peerHeader = 'x-evumi-handoff-peer';
const hopHeader = 'x-evumi-handoff-hop';
const runbook = 'docs/single-writer-recovery.md';
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/** Planned single-writer handoff. This is not a replica election or database replication protocol. */
/** The factory's signal fires when a shutdown can no longer wait for open(): give up on remote checks, then close normally. */
export function serveWithHandoff(options: HandoffOptions, factory: (signal: AbortSignal) => OwnedRuntime) {
  if (options.secret.length < 32) throw new Error('Handoff requires an internal secret of at least 32 characters');
  const idleTimeout = options.idleTimeout !== undefined ? validServerIdleTimeoutSeconds(options.idleTimeout) : serverIdleTimeoutSeconds();
  const lease = new OwnershipFile(options.directory);
  const cutover = new CutoverFile(options.directory);
  if (options.cutover && (!validCutoverID(options.cutover.id) || options.cutover.secret.length < 32 || options.cutover.secret === options.secret))
    throw new Error('Cutover requires its own ID and separate migration secret');
  let cutoverBusy = false;
  let prepared = false;
  let quiesced = false;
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
  const identity = options.identity ?? restartOwner(options.directory);
  /** Tells this process apart from another one that presents the same identity. */
  const boot = randomUUID();
  const graceMs = options.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS;
  // Nothing may activate from the record until the restart identity has been checked against it.
  let recovering = true;
  // Another live process presents this identity: nothing recorded under it may be opened here.
  let duplicated = false;
  let offering = false;
  let released = false;
  /** A shutdown used up its share for requests, then for everything remote. */
  let hurried = false;
  let forced = false;
  let forceClose: AbortController | undefined;
  let forceOpen: AbortController | undefined;
  const mine: Owner = { id: identity.id, url: '', compatibility: options.compatibility };
  // Timing only. A failing logger never changes the outcome of a handoff.
  const note = (line: string) => { try { (options.log ?? console.log)('Evumi handoff ' + line); } catch { /* ignored */ } };
  const since = (start: number) => Math.round(performance.now() - start);
  function authorized(request: Request) {
    const got = Buffer.from(request.headers.get(authHeader) || '');
    const want = Buffer.from(options.secret);
    return got.length === want.length && timingSafeEqual(got, want);
  }
  /** Bounds the runtime's remote cleanup. The database close inside it has no limit. */
  async function closeRuntime(current: OwnedRuntime) {
    const controller = forceClose = new AbortController();
    if (forced) controller.abort();
    const timer = setTimeout(() => controller.abort(), options.closeTimeoutMs ?? 30_000);
    try { await current.close(controller.signal); }
    finally { clearTimeout(timer); forceClose = undefined; }
  }
  /** Asks the recorded owner who it is. Silence is never proof that it is gone. */
  async function holder(owner: Owner): Promise<{ id?: string; boot?: string } | undefined> {
    for (const path of ['/_evumi/identity', '/_evumi/owner']) {
      try {
        const response = await fetch(new URL(path, owner.url), {
          headers: { [authHeader]: options.secret }, redirect: 'error', signal: AbortSignal.timeout(1000),
        });
        const value = response.ok ? await response.json() : undefined;
        await response.body?.cancel().catch(() => {});
        if (typeof value?.id === 'string') return value;
      } catch { /* Unreachable, or a version without this endpoint. */ }
    }
  }
  /** An authorized wake assigns nothing. Any answer will do: older versions do not know this path. */
  async function reachable(owner: Owner): Promise<boolean> {
    try {
      const response = await fetch(new URL('/_evumi/wake', owner.url), { method: 'POST', headers: { [authHeader]: options.secret }, redirect: 'error', signal: AbortSignal.timeout(2000) });
      await response.body?.cancel();
      return true;
    } catch { return false; }
  }
  async function standby(owner: Owner, attempts = 1): Promise<boolean> {
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (attempt) await delay(250);
      try {
        const response = await fetch(new URL('/_evumi/standby', owner.url), {
          headers: { [authHeader]: options.secret }, redirect: 'error', signal: AbortSignal.timeout(1000),
        });
        if (response.ok) {
          const value = await response.json();
          return value?.id === owner.id && value?.compatibility === mine.compatibility;
        }
        await response.body?.cancel();
      } catch { /* A retired previous version cannot be a rollback target. */ }
    }
    return false;
  }
  /** Why this instance cannot take the record as it stands, as a category that is safe to log. */
  function fault(state: Ownership | null, answered: boolean): string {
    if (lease.locked()) return 'record-locked';
    if (!state) return 'not-bootstrapped';
    if (state.phase === 'fenced' || state.phase === 'paused' || state.phase === 'retired') return state.phase;
    if (state.owner && state.owner.compatibility !== mine.compatibility) return 'incompatible-owner';
    if (answered) return 'transition-stuck';
    if (identity.source === 'ephemeral') return 'not-a-container-main-process';
    return identity.source === 'created' && !identity.others ? 'identity-missing' : 'identity-mismatch';
  }
  /** One line for operators: never an address, a full owner ID, or anything about tenants. */
  async function explain(label: string, waitedMs: number) {
    let state: Ownership | null;
    try { state = lease.read(); } catch { note(`${label} reason=record-invalid see=${runbook}`); return; }
    // Whoever answers must be the recorded owner; its address may already belong to someone else.
    const answered = !!state?.owner && (await holder(state.owner))?.id === state.owner.id;
    const owner = state?.owner ? createHash('sha256').update(state.owner.id).digest('hex').slice(0, 8) : 'none';
    note(`${label} reason=${fault(state, answered)} phase=${state?.phase ?? 'none'} generation=${state?.generation ?? 0} owner=${owner} ` +
      `ownerAnswers=${answered} identity=${identity.source} identityStore=${identity.store} waitedMs=${waitedMs} see=${runbook}`);
  }
  /** Reclaims what this same container held before it restarted. */
  async function recover() {
    try {
      if (!identity.canRecover || cutover.read()) return;
      const assigned = lease.read();
      if (assigned?.owner?.id !== mine.id) return;
      // The identity must be private to one container. If someone else answers to it, it is not.
      const other = await holder(assigned.owner);
      if (other?.id === mine.id && other.boot !== boot) {
        duplicated = true;
        note(`recovery refused reason=identity-duplicated phase=${assigned.phase} generation=${assigned.generation} see=${runbook}`);
        throw failure = new Error('Another running process presents this instance identity');
      }
      const recovered = lease.recoverOwnProcess(mine);
      if (!recovered) return;
      note(`recovered ownership generation=${recovered.generation} from=${assigned.phase} identityStore=${identity.store}`);
      recovering = false;
      void activate(recovered);
    } finally { recovering = false; }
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
    if (recovering || duplicated || cutover.read()) return;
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
    note(`fenced ownership generation=${state.generation} reason=cleanup-unconfirmed see=${runbook}`);
    try { lease.change(state, { phase: 'fenced', owner: state.owner }); }
    catch { failure = new Error('Ownership recovery requires operator inspection'); }
  }
  async function activate(state: Ownership) {
    if (duplicated || cutover.read() || attemptedGeneration === state.generation || runtime || activation || closing || stopping) return;
    attemptedGeneration = state.generation;
    activation = (async () => {
      let next: OwnedRuntime | undefined;
      const opening = performance.now();
      try {
        const controller = forceOpen = new AbortController();
        if (forced) controller.abort();
        next = factory(controller.signal);
        await next.open();
        // The durable record must still name us; a failed CAS never enables serving.
        lease.change(state, { phase: 'active', owner: mine, ...(state.previous ? { previous: state.previous } : {}) });
        runtime = next;
        served = true;
        failure = undefined;
        note(`took ownership generation=${state.generation} openMs=${since(opening)}`);
      } catch (error) {
        const reason = error instanceof RuntimeCleanupError ? 'cleanup-unconfirmed' : error instanceof OwnershipConflict ? 'record-conflict'
          : error instanceof OpenFailure ? `${error.stage}-open-failed` : 'open-failed';
        note(`activation failed generation=${state.generation} openMs=${since(opening)} reason=${reason}`);
        failure = new Error('Candidate activation failed');
        // Never return ownership until every resource from a partial open is closed.
        try { if (next) await closeRuntime(next); }
        catch { fence(state); return; }
        if (error instanceof RuntimeCleanupError) {
          fence(state);
          return;
        }
        // Everything is closed, so the record may move on. Hand back only to a version that is
        // really waiting; naming a retired one would strand the record on a process that is gone.
        const previous = state.previous && await standby(state.previous, shutdownRequested ? 1 : 3) ? state.previous : undefined;
        try {
          lease.change(state, previous ? { phase: 'opening', owner: previous } : { phase: 'vacant', owner: null });
          if (previous) wake(previous);
        } catch { failure = new Error('Ownership recovery requires operator inspection'); }
      }
    })().finally(() => { activation = undefined; forceOpen = undefined; });
    await activation;
  }
  async function transfer(candidate: Owner) {
    const before = lease.read();
    const busy = () => cutoverBusy || !!cutover.read() || transitioning || shutdownRequested || closing || stopping;
    if (offering || busy() || !runtime || before?.phase !== 'active' || before.owner?.id !== mine.id) return new Response('Owner unavailable', { status: 409 });
    if (candidate.compatibility !== mine.compatibility || candidate.id === mine.id) return new Response('Incompatible candidate', { status: 409 });
    // An offer can outlive its sender, for example while this process was frozen. Never close the
    // database for a candidate that no longer answers. The reason is one that candidates retry.
    // Requests are still served meanwhile, so anything may have changed by the time it answers.
    offering = true;
    let answered: boolean;
    try { answered = await (options.candidateAnswers ?? reachable)(candidate); } finally { offering = false; }
    if (!answered || busy() || !runtime) return new Response('Owner unavailable', { status: 409 });
    transitioning = true;
    let draining: Ownership;
    try { draining = lease.change(before, { phase: 'draining', owner: mine }); }
    catch { transitioning = false; return new Response('Ownership conflict', { status: 409 }); }
    // From here until the candidate reports "took ownership", requests wait instead of being served.
    const drainStart = performance.now();
    try {
      await waitFor(() => active === 0 || hurried, options.drainTimeoutMs ?? 10_000).catch(() => {});
      if (active > 0) {
        lease.change(draining, { phase: 'active', owner: mine });
        note(`kept ownership generation=${draining.generation} drainMs=${since(drainStart)} reason=drain-deadline`);
        // This process is stopping and releases the record itself; the candidate should ask again.
        if (hurried) return new Response('Owner unavailable', { status: 409 });
        return new Response('Drain deadline exceeded; old version retained', { status: 409 });
      }
      const drainMs = since(drainStart), closeStart = performance.now();
      // HTTP stays listening. New requests wait while existing operations/workers finish.
      await closeRuntime(runtime);
      runtime = undefined;
      lease.change(draining, { phase: 'opening', owner: candidate, previous: mine });
      note(`released ownership generation=${draining.generation} drainMs=${drainMs} closeMs=${since(closeStart)}`);
      return new Response('Ownership released');
    } catch {
      fence(draining);
      failure = new Error('Owner close or handoff failed; operator inspection required');
      return new Response('Handoff failed', { status: 503 });
    } finally { transitioning = false; }
  }
  let targetProbe: Promise<boolean> | undefined;
  let targetCheckedAt = 0;
  let targetWasReady = false;
  function targetReady(target: Owner): Promise<boolean> {
    if (targetProbe) return targetProbe;
    if (Date.now() - targetCheckedAt < 100) return Promise.resolve(targetWasReady);
    targetProbe = (async () => {
      try {
        const response = await fetch(new URL('/_evumi/owner', target.url), {
          headers: { [authHeader]: options.secret }, redirect: 'error', signal: AbortSignal.timeout(1000),
        });
        const value = response.ok ? await response.json() : undefined;
        await response.body?.cancel().catch(() => {});
        return value?.ready === true && value?.compatibility === mine.compatibility;
      } catch { return false; }
    })().then(ready => { targetWasReady = ready; targetCheckedAt = Date.now(); return ready; })
      .finally(() => { targetProbe = undefined; });
    return targetProbe;
  }
  async function isReady() {
    const migration = cutover.read();
    if (migration?.phase === 'committed' && migration.target) return targetReady(migration.target);
    if (migration?.phase === 'paused') return !failure && !closing && !stopping;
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
  async function controlCutover(request: Request): Promise<Response> {
    const config = options.cutover;
    const reply = (value: unknown, status = 200) => Response.json(value, { status, headers: { 'cache-control': 'no-store' } });
    if (!config || !cutoverAuthorized(request, options.secret, config.secret)) return reply({ error: 'Not found' }, 404);
    let command: Awaited<ReturnType<typeof cutoverCommand>>;
    try { command = await cutoverCommand(request); } catch { return reply({ error: 'Invalid cutover command' }, 422); }
    if (command.id !== config.id) return reply({ error: 'Cutover ID mismatch' }, 409);
    const record = cutover.read();
    if (record && record.id !== config.id) return reply({ error: 'Another cutover owns this source' }, 409);
    if (command.action === 'status') return reply({ phase: record?.phase || 'serving', prepared, busy: cutoverBusy, target: record?.target, metadata: await runtime?.cutoverMetadata?.() });
    if (cutoverBusy || transitioning || shutdownRequested || closing || stopping) return reply({ error: 'Owner busy' }, 409);
    cutoverBusy = true;
    try {
      if (record?.phase === 'committed') {
        if (command.action !== 'commit' || !sameOwner(record.target, command.target)) return reply({ error: 'Source already committed' }, 409);
        await config.publish(record.target!);
        return reply({ phase: 'committed' });
      }
      const state = lease.read();
      if (state?.owner?.id !== mine.id || (!record && state.phase !== 'active') || !runtime) return reply({ error: 'Call the active source owner' }, 409);
      if (command.action === 'prepare') {
        if (record) return reply({ error: 'Source is paused' }, 409);
        await runtime.prepareCutover?.();
        prepared = true;
        return reply({ phase: 'serving', prepared });
      }
      if (command.action === 'pause') {
        if (record && quiesced) return reply({ phase: record.phase });
        if (!prepared) return reply({ error: 'Prepare the source first' }, 409);
        // Persist before closing writers. A restarted source must never resume implicitly.
        if (!record) {
          lease.change(state, { phase: 'paused', owner: mine });
          cutover.write({ id: config.id, phase: 'paused' });
        }
        await waitFor(() => active === 0, options.drainTimeoutMs ?? 10_000);
        if (runtime.quiesce) await runtime.quiesce();
        else await runtime.close();
        quiesced = true;
        return reply({ phase: 'paused' });
      }
      if (!record || record.phase !== 'paused') return reply({ error: 'Pause the source first' }, 409);
      if (command.action === 'resume') {
        await waitFor(() => active === 0, options.drainTimeoutMs ?? 10_000);
        await runtime.close();
        runtime = undefined;
        const next = factory(new AbortController().signal);
        try { await next.open(); } catch (error) { await next.close(); throw error; }
        runtime = next;
        lease.change(lease.read(), { phase: 'active', owner: mine });
        cutover.clear();
        quiesced = false;
        prepared = false;
        failure = undefined;
        return reply({ phase: 'serving' });
      }
      if (command.action === 'commit') {
        if (!quiesced) return reply({ error: 'Source has not finished pausing' }, 409);
        const target = command.target!;
        if (target.compatibility !== mine.compatibility || target.id === mine.id) return reply({ error: 'Incompatible target' }, 409);
        // Authenticate the nominated listener before retiring the source permanently.
        const response = await fetch(new URL('/_evumi/owner', target.url), {
          headers: { [authHeader]: options.secret }, redirect: 'error', signal: AbortSignal.timeout(5000),
        });
        const identity = response.ok ? await response.json() : undefined;
        await response.body?.cancel().catch(() => {});
        if (identity?.id !== target.id || identity?.compatibility !== mine.compatibility) return reply({ error: 'Target identity unavailable' }, 409);
        await runtime.close();
        runtime = undefined;
        // There is no rollback after this record. A failed publication is safely retried.
        cutover.write({ id: config.id, phase: 'committed', target });
        lease.change(lease.read(), { phase: 'retired', owner: target });
        await config.publish(target);
        return reply({ phase: 'committed' });
      }
      return reply({ error: 'Invalid cutover action' }, 422);
    } catch {
      return reply({ error: 'Cutover did not complete; inspect status before retrying' }, 503);
    } finally { cutoverBusy = false; }
  }
  async function handle(request: Request, peer: string | undefined): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/_evumi/cutover') return controlCutover(request);
    if (cutover.read()?.phase === 'paused' && runtime?.cutoverRequest) {
      const response = await runtime.cutoverRequest(request);
      if (response) return response;
    }
    if (url.pathname === '/_evumi/owner') {
      if (!authorized(request)) return new Response('Not found', { status: 404 });
      const state = lease.read();
      return !cutover.read() && runtime && !failure && !shutdownRequested && !closing && !stopping && !transitioning && state?.phase === 'active' && state.owner?.id === mine.id
        ? Response.json({ id: mine.id, compatibility: mine.compatibility })
        : new Response('unavailable', { status: 503 });
    }
    if (url.pathname === '/_evumi/identity') {
      if (!authorized(request)) return new Response('Not found', { status: 404 });
      return Response.json({ id: mine.id, boot, compatibility: mine.compatibility }, { headers: { 'cache-control': 'no-store' } });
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
      if (!validOwner(candidate) || !await namesSource(candidate.url, controlSource(peer, request.headers.get('x-evumi-gateway-peer')), options.resolveHost))
        return new Response('Invalid candidate', { status: 400 });
      return transfer(candidate);
    }
    if (url.pathname === '/_evumi/ready' || url.pathname === '/health/ready') {
      const ready = await isReady();
      if (!ready || url.pathname === '/_evumi/ready' || cutover.read()?.phase === 'paused')
        return new Response(ready ? 'ok' : 'not ready', { status: ready ? 200 : 503, headers: { 'cache-control': 'no-store' } });
    }
    const deadline = Date.now() + (options.requestTimeoutMs ?? 20_000);
    let queued = false;
    const leaveQueue = () => { if (queued) { waiting--; queued = false; } };
    try {
    while (!stopping && !released && !request.signal.aborted && Date.now() < deadline) {
      const migration = cutover.read();
      const state = migration?.phase === 'committed' && migration.target && await targetReady(migration.target)
        ? { phase: 'active', owner: migration.target }
        : migration ? null : lease.read();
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
          // A relayed request names its client-facing peer (empty when unknown), never the sibling's address.
          const originalPeer = authorized(request) && headers.has(peerHeader) ? headers.get(peerHeader) || undefined : peer;
          headers.delete(authHeader); headers.delete(peerHeader); headers.delete(hopHeader); headers.delete('x-evumi-gateway-peer');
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
          const headers = stripHopByHopHeaders(new Headers(request.headers));
          headers.set(authHeader, options.secret);
          headers.set(peerHeader, authorized(request) && request.headers.has(peerHeader) ? request.headers.get(peerHeader)! : peer || '');
          headers.set(hopHeader, String(hops + 1));
          // No mutation retries: an ambiguous response is never replayed against another owner.
          try {
            const response = await fetch(new URL(url.pathname + url.search, state.owner.url), proxyFetchInit({ method: request.method, headers,
              body: request.body, redirect: 'manual', signal: AbortSignal.any([request.signal, AbortSignal.timeout(Math.max(1, deadline - Date.now()))]),
            }));
            return proxyResponse(request.method, response);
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
  const server = Bun.serve({ port: options.port, hostname: options.hostname ?? '0.0.0.0', idleTimeout, maxRequestBodySize: 512 * 1024 * 1024,
    fetch: (request, server) => handle(request, server.requestIP(request)?.address),
    error: () => new Response('Service operation failed', { status: 500 }),
  });
  const addresses = Object.values(networkInterfaces()).flat().filter(i => i && !i.internal && i.family === 'IPv4');
  const host = options.advertiseHost ?? (addresses.length === 1 ? addresses[0]!.address : undefined);
  if (!host) { server.stop(true); throw new Error('Set BERTH_INSTANCE_HOST or EVUMI_HANDOFF_HOST to the private container address'); }
  mine.url = `http://${host}:${options.advertisePort ?? server.port}/`;
  if (!validOwner(mine)) { server.stop(true); throw new Error('Invalid handoff address or compatibility identifier'); }
  const idlePollMs = options.idlePollMs ?? 1000;
  if (!Number.isSafeInteger(idlePollMs) || idlePollMs < 1) throw new Error('Invalid handoff idle poll interval');
  const timer = setInterval(poll, idlePollMs);
  let offered = false;
  const admissionStart = performance.now();
  // On its own timer: an offer to a frozen owner can stay unanswered until the deadline.
  const explanation = setTimeout(() => {
    if (!served && !runtime && !activation && !shutdownRequested) void explain('waiting for ownership', since(admissionStart));
  }, 5000);
  const ready = (async () => {
    await recover();
    // A retired source only forwards. It never re-enters the volume ownership protocol.
    if (cutover.read()) { served = true; return; }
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
        offered = true;
        let response: Response, reason: string;
        try { response = await fetch(new URL(controlPath, state.owner.url), {
          method: 'POST', headers: { [authHeader]: options.secret, 'content-type': 'application/json' },
          body: JSON.stringify(mine), redirect: 'error', signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())),
        });
        reason = await response.text(); }
        // An unreachable owner may only be behind a short network failure. Keep asking until the
        // deadline; a repeated offer is refused unless that owner is still the active one.
        catch { response = new Response(null, { status: 409 }); reason = 'Owner unavailable'; await delay(250); }
        if (!response.ok && !(response.status === 409 && ['Owner unavailable', 'Ownership conflict'].includes(reason)))
          throw new Error('Existing owner refused handoff');
      }
      // Contenders wait for the current transfer. A timeout never steals its ownership.
      await delay(20);
    }
    // Activated between two passes while a shutdown or the deadline ended the loop.
    if (served) return;
    throw new Error('Existing owner is not ready or compatible before handoff deadline');
  })().catch(async error => {
    const activationFailed = !!failure;
    // Settle a failed activation's cleanup first, so that a caller may exit on this rejection.
    await activation;
    failure ??= new Error('Instance did not complete ownership admission');
    if (!activationFailed && !shutdownRequested) await explain('admission failed', since(admissionStart));
    throw error;
  }).finally(() => clearTimeout(explanation));
  // Rejections remain available to the caller without becoming an unhandled rejection.
  void ready.catch(() => {});
  let shutdown: Promise<void> | undefined;
  function close() { return shutdown ??= stop(); }
  async function stop() {
    if (stopping || closing) return;
    shutdownRequested = true;
    const started = performance.now();
    let stage = 'admission';
    // The platform kills this process at its own deadline. Before that, requests get 40% of the
    // grace period and queues until 60%; the rest is for the database, which is never cut short.
    const drainLeft = () => Math.max(50, Math.min(options.drainTimeoutMs ?? 10_000, graceMs * 0.4 - since(started)));
    const timers = [
      setTimeout(() => { hurried = true; }, graceMs * 0.4),
      setTimeout(() => { forced = true; forceClose?.abort(); forceOpen?.abort(); }, graceMs * 0.6),
      setTimeout(() => note(`shutdown overdue reason=shutdown-timeout stage=${stage} graceMs=${graceMs} see=${runbook}`), graceMs),
    ];
    try {
      // An already accepted request can assign ownership after shutdown was requested.
      // Settle admission while activation still runs, then return its resources safely.
      await ready.catch(() => {});
      await waitFor(() => !transitioning && !cutoverBusy, options.handoffTimeoutMs ?? 120_000);
      // The owner may still be closing for an offer whose answer never arrived.
      if (offered && !runtime && lease.read()?.phase === 'draining')
        await waitFor(() => lease.read()?.phase !== 'draining', drainLeft()).catch(() => {});
      const assigned = lease.read();
      if (assigned?.phase === 'opening' && assigned.owner?.id === mine.id) await activate(assigned);
      await activation;
      closing = true; clearInterval(timer);
      if (runtime && cutover.read()) { stage = 'close'; await closeRuntime(runtime); runtime = undefined; }
      if (runtime) {
        let previous: Owner | undefined, draining: Ownership | undefined, blocked: unknown;
        try {
          const state = lease.read();
          if (state?.owner?.id !== mine.id) throw new Error('Unexpected ownership; operator fencing required');
          if (state.previous && await standby(state.previous)) previous = state.previous;
          draining = lease.change(state, { phase: 'draining', owner: mine, ...(previous ? { previous } : {}) });
        } catch (error) {
          // The record cannot be updated. The database is still ours to close.
          blocked = error; transitioning = true;
          note(`shutdown cannot update the record reason=${lease.locked() ? 'record-locked' : 'record-conflict'} see=${runbook}`);
        }
        stage = 'drain';
        const drainStart = performance.now();
        try { await waitFor(() => active === 0, drainLeft()); }
        catch { note(`shutdown continues with unfinished requests reason=drain-timeout active=${active}`); }
        const drainMs = since(drainStart), closeStart = performance.now();
        stage = 'close';
        try { await closeRuntime(runtime); } catch (error) { if (draining) fence(draining); throw error; }
        runtime = undefined;
        if (!draining) throw blocked;
        stage = 'release';
        if (previous) {
          lease.change(draining, { phase: 'opening', owner: previous });
          wake(previous);
        } else {
          lease.change(draining, { phase: 'vacant', owner: null });
          // Nobody will serve the requests that are still waiting here.
          released = true;
        }
        note(`released ownership generation=${draining.generation} drainMs=${drainMs} closeMs=${since(closeStart)}`);
        // The database is already released: waiting only lets requests held here reach the previous version.
        if (previous) await waitFor(() => { const current = lease.read(); return current?.phase === 'active' && current.owner?.id === previous.id; },
          Math.min(options.requestTimeoutMs ?? 20_000, Math.max(250, graceMs * 0.9 - since(started))))
          .catch(() => note(`shutdown continues before the previous version is serving generation=${draining.generation}`));
      }
      stage = 'http';
      // Keep already accepted requests alive while the HTTP server drains. They may
      // have arrived through the previous owner's forwarding connection before the
      // ownership record changed and must finish against the restored owner.
      const cut = setTimeout(() => { void server.stop(true); }, Math.max(250, graceMs * 0.9 - since(started)));
      timers.push(cut);
      await server.stop();
      stopping = true;
    } finally { for (const value of timers) clearTimeout(value); }
  }
  return { server, ready, close, owner: mine };
}
