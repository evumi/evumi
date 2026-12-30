/** Docker kills a container 10 s after SIGTERM by default; finish inside that. */
export const DEFAULT_SHUTDOWN_GRACE_MS = 8000;

/** How long this process may take to stop. Set it a little below the platform's own kill timeout. */
export function shutdownGraceMs(env: Record<string, string | undefined> = process.env): number {
  const raw = env.EVUMI_SHUTDOWN_GRACE_MS;
  if (raw === undefined || raw === '') return DEFAULT_SHUTDOWN_GRACE_MS;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || value < 1000 || value > 600_000)
    throw new Error('EVUMI_SHUTDOWN_GRACE_MS must be an integer between 1000 and 600000');
  return value;
}

/**
 * Waits for work a shutdown can do without (queue clients, schedulers). Once `signal` fires, or when
 * the work fails, `abort` severs its connections and the wait ends shortly after, settled or not:
 * with Redis gone some of these promises never settle. Never use it for a database close.
 * Without a signal it waits as long as the work takes.
 */
export async function settleOrAbort(work: Promise<unknown>, abort: () => void, signal?: AbortSignal, settleMs = 250): Promise<'settled' | 'failed' | 'aborted'> {
  const outcome = work.then(() => 'settled' as const, () => 'failed' as const);
  let onAbort: (() => void) | undefined;
  const first = await (signal ? Promise.race([outcome, new Promise<'aborted'>(resolve => {
    onAbort = () => resolve('aborted');
    signal.aborted ? onAbort() : signal.addEventListener('abort', onAbort, { once: true });
  })]) : outcome);
  if (onAbort) signal!.removeEventListener('abort', onAbort);
  if (first === 'settled') return first;
  abort();
  if (first === 'aborted') {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([outcome, new Promise(resolve => { timer = setTimeout(resolve, settleMs); })]);
    clearTimeout(timer);
  }
  return first;
}

/** Stops waiting for `work` once `signal` fires. The caller must then close whatever `work` was using. */
export async function abandonOn<T>(signal: AbortSignal, work: Promise<T>): Promise<T> {
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      onAbort = () => reject(new Error('Abandoned by shutdown'));
      signal.aborted ? onAbort() : signal.addEventListener('abort', onAbort, { once: true });
    })]);
  } finally { signal.removeEventListener('abort', onAbort!); }
}

/** Runs `close` once on SIGTERM/SIGINT, then exits even if an abandoned connection keeps the event loop alive. */
export function exitOnSignal(name: string, close: () => Promise<void>) {
  let started = false;
  const stop = () => {
    if (started) return;
    started = true;
    void close().then(() => 0, () => {
      console.error(`${name} shutdown did not complete cleanly; see the ownership lines above`);
      return 1;
    }).then(code => {
      process.exitCode = code;
      // Unreferenced: an idle process exits by itself at once, after flushing what it still sends.
      setTimeout(() => process.exit(code), 500).unref();
    });
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}
