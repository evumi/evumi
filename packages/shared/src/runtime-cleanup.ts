/** Cleanup must prove all writers released their resources before another writer opens. */
export class RuntimeCleanupError extends Error {
  constructor() { super('Runtime cleanup could not confirm resource release'); }
}
