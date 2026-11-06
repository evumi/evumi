/**
 * Tracks something that keeps failing while Redis is unreachable: one line when the outage
 * starts and one when it ends, instead of a line per attempt, and a growing retry delay. Only the
 * error's code or class is logged; Redis messages can carry connection addresses. A failure
 * `quiet` ms after the last one starts a new outage: some callers never see a success.
 */
export function outage(
  label: string,
  base: number,
  max = 5000,
  log: Pick<Console, "error"> = console,
  quiet = 30000,
) {
  let failures = 0,
    since = 0,
    last = 0;
  return {
    /** Records a failed attempt; returns the delay before the next one. */
    fail(error: unknown, now = Date.now()) {
      if (failures && now - last >= quiet) failures = 0;
      last = now;
      if (!failures++) {
        since = now;
        log.error(`${label} failed (repeats are not logged)`, kind(error));
      }
      return Math.min(max, base * 2 ** Math.min(failures - 1, 16));
    },
    /** Records a successful attempt; returns the normal delay. */
    ok(now = Date.now()) {
      if (failures)
        log.error(
          `${label} recovered after ${failures} failed attempts in ${now - since} ms`,
        );
      failures = 0;
      return base;
    },
  };
}

function kind(error: unknown) {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && /^[A-Z0-9_]{1,40}$/.test(code)) return code;
  return error instanceof Error ? error.name : typeof error;
}
