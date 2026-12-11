/**
 * Runs at most `max` requests at a time, in the order they were asked for. The analytics process
 * answers one query at a time, so a board with thirty widgets queues its reports instead of
 * sending them all at once. A request cancelled while it waits never starts.
 */
export type RequestLimiter = <T>(task: () => Promise<T>, signal?: AbortSignal) => Promise<T>;

export function createRequestLimiter(max: number): RequestLimiter {
  let active = 0;
  const waiting: (() => void)[] = [];
  const release = () => {
    active--;
    waiting.shift()?.();
  };
  return <T>(task: () => Promise<T>, signal?: AbortSignal) =>
    new Promise<T>((resolve, reject) => {
      const aborted = () => signal!.reason ?? new DOMException("The request was cancelled", "AbortError");
      const start = () => {
        signal?.removeEventListener("abort", cancel);
        active++;
        let running: Promise<T>;
        try { running = task(); } catch (error) { running = Promise.reject(error); }
        // The slot is free before the caller sees the result, so the next report is already on its way.
        running.then((value) => { release(); resolve(value); }, (error) => { release(); reject(error); });
      };
      const cancel = () => {
        const position = waiting.indexOf(start);
        if (position >= 0) waiting.splice(position, 1);
        reject(aborted());
      };
      if (signal?.aborted) return reject(aborted());
      if (active < max) return start();
      waiting.push(start);
      signal?.addEventListener("abort", cancel, { once: true });
    });
}
