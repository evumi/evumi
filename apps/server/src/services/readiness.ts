import { queueFault } from '@evumi/queue';

export type NotReadyReason = 'redis_unreachable' | 'redis_timeout' | 'queue_requires_recovery' | 'intake_directory' | 'unknown';
export type Readiness = { ready: true; ms: number } | { ready: false; reason: NotReadyReason; ms: number };
export type ReadinessOptions = {
  role: 'app' | 'intake';
  queue: { health(connectMs?: number): Promise<unknown> };
  directory?: { ready(): Promise<boolean> };
  /** Must stay under the platform's probe timeout, or a slow dependency reads as a dead instance. */
  deadlineMs?: number;
  log?: Pick<Console, 'error'>;
  now?: () => number;
};

/**
 * The readiness verdict with its own deadline and a reason category. One line is logged when the
 * verdict or its reason changes, not per probe. A line carries the role, the category and
 * milliseconds only: Redis errors and addresses never reach the log or the response.
 */
export function readiness(options: ReadinessOptions) {
  const deadline = options.deadlineMs ?? 1500, log = options.log ?? console, now = options.now ?? Date.now;
  let stage: NotReadyReason = 'redis_timeout';
  let running: Promise<NotReadyReason | null> | undefined;
  let reported: NotReadyReason | undefined, since = 0, failures = 0;
  // Probes that arrive while a check is still pending share it: a hanging dependency must not
  // collect one more queued command per probe.
  const check = () => running ??= (async (): Promise<NotReadyReason | null> => {
    stage = 'redis_timeout';
    // Half the deadline to connect, so a Redis that cannot be reached is not reported as slow.
    try { await options.queue.health(Math.floor(deadline / 2)); } catch (error) { return queueFault(error); }
    if (!options.directory) return null;
    stage = 'intake_directory';
    try { return await options.directory.ready() ? null : 'intake_directory'; } catch { return 'intake_directory'; }
  })().finally(() => { running = undefined; });
  return async (): Promise<Readiness> => {
    const started = now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const reason = await Promise.race([check(), new Promise<NotReadyReason>(resolve => { timer = setTimeout(() => resolve(stage), deadline); })]);
    clearTimeout(timer);
    const ms = Math.round(now() - started);
    if (!reason) {
      if (reported) log.error(`Readiness recovered: role=${options.role} after ${failures} failed checks in ${Math.round(now() - since)} ms`);
      reported = undefined; failures = 0;
      return { ready: true, ms };
    }
    if (!reported) { since = started; failures = 0; }
    failures++;
    if (reported !== reason) log.error(`Readiness failed (repeats are not logged): role=${options.role} reason=${reason} ms=${ms}`);
    reported = reason;
    return { ready: false, reason, ms };
  };
}
