/** Retry a failed script fetch before giving up on the queued first pageview. */
export async function loadUpstream<T>(
  load: () => Promise<T>,
  wait: (milliseconds: number) => Promise<void> = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)),
): Promise<T> {
  const delays = [250, 1000];
  for (let attempt = 0; ; attempt++) {
    try { return await load(); }
    catch (error) {
      if (attempt === delays.length) throw error;
      await wait(delays[attempt]!);
    }
  }
}
