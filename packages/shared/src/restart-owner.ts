import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync, openSync, closeSync, fsyncSync, realpathSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { join } from 'node:path';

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

/** PID 1 (or a direct child of docker-init/tini under `init: true`) cannot outlive a container restart. */
export function restartOwner(directory: string): { id: string; canRecover: boolean } {
  if (!isPrimaryContainerProcess())
    return { id: randomUUID(), canRecover: false };
  const canonical = realpathSync(directory);
  if (claimed.has(canonical)) throw new Error('This process already owns the handoff directory');
  claimed.add(canonical);
  // This is the container's private writable layer, never the shared database volume.
  const root = join(homedir(), '.evumi-owners');
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const key = createHash('sha256').update(hostname()).update('\0').update(canonical).digest('hex');
  const file = join(root, key + '.json');
  let id: string;
  try {
    id = JSON.parse(readFileSync(file, 'utf8')).id;
    if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error('Invalid container owner identity');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    id = randomUUID();
    const temporary = file + '.' + randomUUID();
    const fd = openSync(temporary, 'wx', 0o600);
    try { writeFileSync(fd, JSON.stringify({ id })); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(temporary, file);
    const dir = openSync(root, 'r');
    try { fsyncSync(dir); } finally { closeSync(dir); }
  }
  return { id, canRecover: true };
}
