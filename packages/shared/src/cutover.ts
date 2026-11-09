import { timingSafeEqual } from 'node:crypto';
import { mkdirSync, openSync, closeSync, writeFileSync, readFileSync, renameSync, fsyncSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { validOwner, type Owner } from './ownership';

export type CutoverRecord = { id: string; phase: 'paused' | 'committed'; target?: Owner };
export type CutoverOptions = {
  id: string;
  secret: string;
  /** Must publish the target's admission grant only after the source is durably committed. */
  publish(target: Owner): Promise<void>;
};

/** A separate durable fence also prevents older volume-mode processes from being restarted. */
export class CutoverFile {
  private readonly file: string;
  constructor(private readonly directory: string) {
    this.file = join(directory, 'cutover.json');
  }
  read(): CutoverRecord | undefined {
    let text: string;
    try { text = readFileSync(this.file, 'utf8'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
    const record = JSON.parse(text) as CutoverRecord;
    if (!validCutoverID(record.id) || !['paused', 'committed'].includes(record.phase) ||
      (record.phase === 'committed' && !validOwner(record.target))) throw new Error('Invalid cutover record');
    return record;
  }
  write(record: CutoverRecord) {
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const temporary = join(this.directory, `cutover-${crypto.randomUUID()}.tmp`);
    const fd = openSync(temporary, 'wx', 0o600);
    try { writeFileSync(fd, JSON.stringify(record)); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(temporary, this.file);
    this.sync();
  }
  clear() {
    unlinkSync(this.file);
    this.sync();
  }
  private sync() {
    const fd = openSync(this.directory, 'r');
    try { fsyncSync(fd); } finally { closeSync(fd); }
  }
}

export const validCutoverID = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(value);

export function cutoverAuthorized(request: Request, internalSecret: string, secret: string) {
  const equal = (actual: string, expected: string) => {
    const left = Buffer.from(actual), right = Buffer.from(expected);
    return left.length === right.length && timingSafeEqual(left, right);
  };
  return equal(request.headers.get('x-evumi-handoff-auth') || '', internalSecret) &&
    equal(request.headers.get('x-evumi-migration-token') || '', secret);
}

export async function cutoverCommand(request: Request): Promise<{ action: string; id: string; target?: Owner }> {
  if (request.method !== 'POST' || !request.headers.get('content-type')?.startsWith('application/json')) throw new Error('JSON POST required');
  const reader = request.body?.getReader();
  if (!reader) throw new Error('Missing body');
  const chunks: Uint8Array[] = [];
  let size = 0;
  const timeout = setTimeout(() => { void reader.cancel(); }, 5000);
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > 4096) { await reader.cancel(); throw new Error('Body too large'); }
      chunks.push(part.value);
    }
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!value || !validCutoverID(value.id) || !['status', 'prepare', 'pause', 'resume', 'commit'].includes(value.action)) throw new Error('Invalid command');
    if (value.action === 'commit' && !validOwner(value.target)) throw new Error('Invalid target');
    return { action: value.action, id: value.id, ...(value.action === 'commit' ? {
      target: { id: value.target.id, url: value.target.url, compatibility: value.target.compatibility },
    } : {}) };
  } finally { clearTimeout(timeout); reader.releaseLock(); }
}
