import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync, openSync, closeSync, fsyncSync, realpathSync, lstatSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { instanceState } from './host-platform';

const claimed = new Set<string>();
const INIT_REAPERS = new Set(['docker-init', 'tini', 'dumb-init']);

function isPrimaryContainerProcess(): boolean {
  if (process.platform !== 'linux') return false;
  if (process.pid === 1) return true;
  if (process.ppid !== 1) return false;
  try {
    const comm = readFileSync('/proc/1/comm', 'utf8').trim();
    return INIT_REAPERS.has(comm);
  } catch {
    return false;
  }
}

export type RestartIdentity = {
  id: string;
  /** This process may reclaim ownership recorded under `id`: its predecessor cannot still be running. */
  canRecover: boolean;
  /** restored: read back after a restart. created: none was stored. ephemeral: not a container's main process. */
  source: 'restored' | 'created' | 'ephemeral';
  /** Where the identity lives. The writable layer does not survive a restart on every runtime (gVisor). */
  store: 'platform' | 'writable-layer' | 'none';
  /** The private store holds identities written under another hostname, instance ID or data directory. */
  others: boolean;
};

const within = (path: string, parent: string) => path === parent || path.startsWith(parent.endsWith(sep) ? parent : parent + sep);

/** A platform directory that could be shared proves nothing, so refuse to start on it. */
function platformStore(directory: string, canonical: string): string {
  const info = lstatSync(directory);
  if (!info.isDirectory()) throw new Error('The instance state directory must be a real directory');
  const root = realpathSync(directory), data = dirname(canonical);
  if (within(root, data) || within(data, root)) throw new Error('The instance state directory must be separate from the data volume');
  if (info.mode & 0o002) throw new Error('The instance state directory must not be world-writable');
  return root;
}

/**
 * The identity of this container across its own restarts.
 *
 * PID 1 (or a direct child of docker-init/tini under `init: true`) cannot outlive a container
 * restart, so finding our own private identity again proves the previous writer is gone. That holds
 * only while the identity is private to one container: it comes from the platform's per-container
 * directory or the container's writable layer, never from the shared data volume, and it is bound
 * to the hostname and the platform's instance ID so that a copied store is not recognized.
 */
export function restartOwner(directory: string, env: Record<string, string | undefined> = process.env): RestartIdentity {
  const platform = instanceState(env);
  if (!isPrimaryContainerProcess())
    return { id: randomUUID(), canRecover: false, source: 'ephemeral', store: 'none', others: false };
  const canonical = realpathSync(directory);
  if (claimed.has(canonical)) throw new Error('This process already owns the handoff directory');
  const root = platform ? join(platformStore(platform.directory, canonical), 'evumi-owners') : join(homedir(), '.evumi-owners');
  claimed.add(canonical);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const key = createHash('sha256').update(hostname()).update('\0').update(canonical);
  if (platform) key.update('\0').update(platform.instance);
  const file = join(root, key.digest('hex') + '.json');
  const store = platform ? 'platform' : 'writable-layer';
  const others = readdirSync(root).some(name => name.endsWith('.json') && join(root, name) !== file);
  try {
    const id = JSON.parse(readFileSync(file, 'utf8')).id;
    if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id)) throw new Error('Invalid container owner identity');
    return { id, canRecover: true, source: 'restored', store, others };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const id = randomUUID();
  const temporary = file + '.' + randomUUID();
  const fd = openSync(temporary, 'wx', 0o600);
  try { writeFileSync(fd, JSON.stringify({ id })); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(temporary, file);
  const dir = openSync(root, 'r');
  try { fsyncSync(dir); } finally { closeSync(dir); }
  return { id, canRecover: true, source: 'created', store, others };
}
