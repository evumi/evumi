/** Cleanup must prove all writers released their resources before another writer opens. */
export class RuntimeCleanupError extends Error {
  constructor() { super('Runtime cleanup could not confirm resource release'); }
}

/** Which part of a runtime failed to open. The cause may name hosts or paths, so it is never logged. */
export class OpenFailure extends Error {
  constructor(readonly stage: 'storage' | 'queue', cause: unknown) { super(`Unable to open ${stage}`, { cause }); }
}
/** Tags a failure with its stage. Unconfirmed cleanup keeps its own type: it fences the writer. */
export async function openStage<T>(stage: OpenFailure['stage'], open: () => T | Promise<T>): Promise<T> {
  try { return await open(); }
  catch (error) { throw error instanceof RuntimeCleanupError || error instanceof OpenFailure ? error : new OpenFailure(stage, error); }
}
