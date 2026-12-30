// Settings a host platform such as Berth provides. Berth names them generically; the older
// Evumi names stay as fallbacks for other deployments.

/** The address this instance advertises to its peers (a per-instance alias on Berth). */
export const advertiseHost = (env: Record<string, string | undefined> = process.env) =>
  env.BERTH_INSTANCE_HOST || env.EVUMI_HANDOFF_HOST;

/**
 * A directory the platform mounts into exactly one container, keeps across that container's
 * restarts and never hands to another one, plus that container's unique ID. See
 * docs/single-writer-recovery.md for the contract. Undefined: no platform support.
 */
export function instanceState(env: Record<string, string | undefined> = process.env): { directory: string; instance: string } | undefined {
  const directory = env.BERTH_INSTANCE_STATE_DIR || env.EVUMI_INSTANCE_STATE_DIR;
  if (!directory) return undefined;
  const instance = env.BERTH_INSTANCE_ID || env.EVUMI_INSTANCE_ID || '';
  if (!directory.startsWith('/')) throw new Error('The instance state directory must be an absolute path');
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{7,127}$/.test(instance))
    throw new Error('An instance state directory requires BERTH_INSTANCE_ID (or EVUMI_INSTANCE_ID): 8 to 128 characters, unique to this container');
  return { directory, instance };
}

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
