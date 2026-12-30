import { existsSync, mkdirSync, openSync, closeSync, writeFileSync, readFileSync, renameSync, unlinkSync, rmdirSync, fsyncSync } from 'node:fs';
import { join } from 'node:path';

export type Owner = { id: string; url: string; compatibility: string };
export type Ownership = { protocol: 1; generation: number; phase: 'vacant' | 'opening' | 'active' | 'draining' | 'fenced' | 'paused' | 'retired'; owner: Owner | null; previous?: Owner };
export class OwnershipConflict extends Error {}

/** No clock-based expiry: a slow/partitioned writer must never lose its files to a second writer. */
export class OwnershipFile {
  private readonly file: string;
  protected readonly mutex: string;
  constructor(protected readonly directory: string) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.file = join(directory, 'ownership.json');
    this.mutex = join(directory, 'mutation.lock');
  }
  read(): Ownership | null {
    let text: string;
    try { text = readFileSync(this.file, 'utf8'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
    const state = JSON.parse(text) as Ownership;
    if (state.protocol !== 1 || !Number.isSafeInteger(state.generation) || state.generation < 1 ||
      !['vacant', 'opening', 'active', 'draining', 'fenced', 'paused', 'retired'].includes(state.phase) ||
      (state.phase === 'vacant' ? state.owner !== null : !validOwner(state.owner)) || (state.previous !== undefined && !validOwner(state.previous))) {
      throw new Error('Invalid ownership record; operator recovery required');
    }
    return state;
  }
  /** Someone is changing the record right now, or crashed while doing so. */
  locked(): boolean { return existsSync(this.mutex); }
  /** Only a restarted container's PID 1 may call this, for its own durable identity. */
  recoverOwnProcess(owner: Owner): Ownership | null {
    const state = this.read();
    if (!state || state.owner?.id !== owner.id) return null;
    if (state.owner.compatibility !== owner.compatibility || ['fenced', 'paused', 'retired'].includes(state.phase)) return null;
    // Use the normal CAS mutex. Never remove a lock another container may be holding.
    return this.change(state, { phase: 'opening', owner, ...(state.previous ? { previous: state.previous } : {}) });
  }
  change(expected: Ownership | null, next: Omit<Ownership, 'protocol' | 'generation'>): Ownership {
    // mkdir is an atomic host filesystem operation even when fcntl is sandbox-local.
    // A crash holding this mutex fails closed; only an operator who fenced all owners may remove it.
    try { mkdirSync(this.mutex, { mode: 0o700 }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new OwnershipConflict('Ownership update in progress or requires recovery');
      throw error;
    }
    return this.commit(expected, next);
  }
  /** Compare, write, sync, rename, sync. The caller holds the mutex; this releases it. */
  protected commit(expected: Ownership | null, next: Omit<Ownership, 'protocol' | 'generation'>, release = () => rmdirSync(this.mutex)): Ownership {
    let temporary: string | undefined;
    try {
      const actual = this.read();
      if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new OwnershipConflict('Ownership changed');
      const record: Ownership = { protocol: 1, generation: (actual?.generation ?? 0) + 1, ...next };
      temporary = join(this.directory, `pending-${crypto.randomUUID()}`);
      const fd = openSync(temporary, 'wx', 0o600);
      try { writeFileSync(fd, JSON.stringify(record)); fsyncSync(fd); } finally { closeSync(fd); }
      renameSync(temporary, this.file); temporary = undefined;
      const dir = openSync(this.directory, 'r');
      try { fsyncSync(dir); } finally { closeSync(dir); }
      return record;
    } finally {
      if (temporary) unlinkSync(temporary);
      release();
    }
  }
}
/** Loopback and RFC 1918 ranges: the only addresses an owner may advertise. */
export const privateIPv4 = (address: string) => /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)[\d.]+$/.test(address);
export function validOwner(value: unknown): value is Owner {
  if (!value || typeof value !== 'object') return false;
  const owner = value as Owner;
  if (typeof owner.id !== 'string' || !/^[a-zA-Z0-9-]{1,80}$/.test(owner.id) ||
    typeof owner.compatibility !== 'string' || !/^[a-zA-Z0-9._-]{1,100}$/.test(owner.compatibility) || typeof owner.url !== 'string') return false;
  try {
    const url = new URL(owner.url);
    return url.protocol === 'http:' && !!url.port && url.pathname === '/' && !url.search && !url.hash && !url.username && !url.password &&
      (privateIPv4(url.hostname) ||
        // A single label resolves only on the private network (Berth's per-instance alias).
        /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(url.hostname) && !/^[\d]+$/.test(url.hostname));
  } catch { return false; }
}

export function sameOwner(left: Owner | undefined, right: Owner | undefined) {
  return !!left && !!right && left.id === right.id && left.url === right.url && left.compatibility === right.compatibility;
}
