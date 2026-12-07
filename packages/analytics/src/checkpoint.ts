import type { DuckDBConnection } from "@duckdb/node-api";

/** True when `db` is a persistent file/object catalog rather than an in-memory database. */
export async function isPersistentCatalog(
  connection: DuckDBConnection,
  db: string,
): Promise<boolean> {
  const rows = (
    await connection.runAndReadAll(
      `SELECT path FROM duckdb_databases() WHERE database_name = ?`,
      [db],
    )
  ).getRowObjectsJson() as Array<{ path?: unknown }>;
  return Boolean(rows[0]?.path);
}

/**
 * Best-effort post-commit CHECKPOINT for persistent catalogs only.
 * Skips `:memory:` catalogs and warns instead of throwing so an already-committed
 * transaction never surfaces as a 500 error.
 */
export async function checkpointCatalog(
  connection: DuckDBConnection,
  db: string,
): Promise<void> {
  try {
    if (await isPersistentCatalog(connection, db)) {
      await connection.run(`CHECKPOINT ${db}`);
    }
  } catch (error) {
    console.warn(
      `Post-commit CHECKPOINT failed for ${db}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
