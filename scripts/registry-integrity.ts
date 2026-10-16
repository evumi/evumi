/** A successful npm publish can precede the registry's public metadata. */
export async function waitForRegistryIntegrity(
  read: () => Promise<string | null>,
  expected: string,
  options: {
    attempts?: number;
    delayMs?: number;
    sleep?: (milliseconds: number) => Promise<unknown>;
  } = {},
) {
  const { attempts = 41, delayMs = 15_000, sleep = Bun.sleep } = options;
  for (let attempt = 0; attempt < attempts; attempt++) {
    const actual = await read();
    if (actual === expected) return;
    if (actual !== null)
      throw new Error("Registry integrity does not match release tarball");
    if (attempt + 1 < attempts) await sleep(delayMs);
  }
  throw new Error(
    "Publication accepted, but registry metadata is not available yet. Check registry processing before retrying the release; do not republish blindly.",
  );
}
