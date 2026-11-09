// Settings a host platform such as Berth provides. Berth names them generically; the older
// Evumi names stay as fallbacks for other deployments.

/** The address this instance advertises to its peers (a per-instance alias on Berth). */
export const advertiseHost = (env: Record<string, string | undefined> = process.env) =>
  env.BERTH_INSTANCE_HOST || env.EVUMI_HANDOFF_HOST;

/**
 * The DuckDB writer protocol the platform deployed analytics under (DUCKDB_WRITER) must be the
 * mode this process runs, or another instance may open the database at the same time. Returns
 * why not, or undefined. Unset means the platform runs one writer at a time.
 */
export const writerModeError = (env: Record<string, string | undefined> = process.env) => {
  const writer = env.DUCKDB_WRITER;
  if (!writer) return undefined;
  const mode = env.EVUMI_OWNERSHIP === 'redis' ? 'lease-v1' : env.EVUMI_HANDOFF === '1' ? 'handoff-v1' : '';
  if (writer !== 'handoff-v1' && writer !== 'lease-v1') return `DUCKDB_WRITER must be handoff-v1 or lease-v1`;
  if (writer === mode) return undefined;
  return writer === 'lease-v1'
    ? 'DUCKDB_WRITER=lease-v1 requires EVUMI_OWNERSHIP=redis'
    : 'DUCKDB_WRITER=handoff-v1 requires EVUMI_HANDOFF=1 and no EVUMI_OWNERSHIP=redis';
};

/** Gateway deployments advertise the externally reachable service port to other instances. */
export function advertisePort(env: Record<string, string | undefined> = process.env): number | undefined {
  if (!env.EVUMI_HANDOFF_PORT) return;
  const port = Number(env.EVUMI_HANDOFF_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid EVUMI_HANDOFF_PORT');
  return port;
}
