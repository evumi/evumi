import { Database, type SQLQueryBindings } from 'bun:sqlite';

type Prepared = { finalize(): void };

/** Drizzle uses uncached prepare(), which Bun's default close_v2 leaves alive. */
export class OwnedSQLite extends Database {
  private readonly statements = new Set<Prepared>();
  private readonly collected = new FinalizationRegistry<Prepared>(native => {
    native.finalize();
    this.statements.delete(native);
  });

  override prepare<Result, Params extends SQLQueryBindings | SQLQueryBindings[]>(sql: string, params?: Params) {
    const statement = super.prepare<Result, Params>(sql, params);
    // Retain the native handle, not its JS wrapper. Once the wrapper is collected
    // it can be finalized, but close() can always release it deterministically.
    const native = statement.native as Prepared;
    this.statements.add(native);
    this.collected.register(statement, native, native);
    return statement;
  }

  override close() {
    let failure: unknown;
    for (const native of this.statements) {
      try { native.finalize(); } catch (error) { failure ??= error; }
      this.collected.unregister(native);
    }
    this.statements.clear();
    // Never report a completed handoff while SQLite still owns its WAL or locks.
    super.close(true);
    if (failure) throw failure;
  }
}
