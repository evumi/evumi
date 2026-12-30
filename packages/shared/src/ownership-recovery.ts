/**
 * Offline recovery of a stranded ownership record. An operator runs it (scripts/ownership.ts) after
 * stopping every writer; no service calls it. It moves the record to `vacant` at the next
 * generation through the ordinary mutex, compare and fsync sequence, and nothing else.
 */
import { createHash } from 'node:crypto';
import { closeSync, createReadStream, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmdirSync, statSync, writeFileSync, copyFileSync, constants } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { CutoverFile } from './cutover';
import { OwnershipConflict, OwnershipFile, type Ownership } from './ownership';

export class RecoveryRefused extends Error {}
type Entry = { path: string; bytes: number; sha256: string };
type Manifest = { version: 1; createdAt: string; record: Ownership; files: Entry[] };
/** Rebuilt from the image, or not ours; everything else on the volume is backed up. */
const skipped = new Set(['.web-assets', 'lost+found']);
const shortId = (id: string | undefined) => id ? createHash('sha256').update(id).digest('hex').slice(0, 8) : 'none';

async function digest(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}
function files(root: string, directory = root): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = join(directory, entry.name);
    if (directory === root && skipped.has(entry.name)) return [];
    if (entry.isDirectory()) return files(root, path);
    if (!entry.isFile()) throw new RecoveryRefused(`Unsupported file type on the data volume: ${relative(root, path)}`);
    return [relative(root, path)];
  }).sort();
}
/** Data files only: the ownership directory changes during recovery itself. */
const dataFiles = (root: string, ownership: string) => files(root).filter(path => !path.startsWith(basename(ownership) + sep));
const syncPath = (path: string) => { const fd = openSync(path, 'r'); try { fsyncSync(fd); } finally { closeSync(fd); } };
const contains = (parent: string, path: string) => path === parent || path.startsWith(parent + sep);

class RecoverableOwnership extends OwnershipFile {
  /** Identifies one particular leftover lock, so that a newer one is never mistaken for it. */
  lockToken(): string | null {
    try {
      const info = statSync(this.mutex, { bigint: true });
      return createHash('sha256').update(`${info.dev}:${info.ino}:${info.mtimeNs}`).digest('hex').slice(0, 16);
    } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
  }
  /**
   * Works under a leftover lock instead of removing it first, so nobody can slip in between.
   * The nested directory lets exactly one recovery adopt it.
   */
  vacate(expected: Ownership, staleLock?: string): Ownership {
    const next = { phase: 'vacant' as const, owner: null };
    if (!staleLock) return this.change(expected, next);
    if (this.lockToken() !== staleLock) throw new RecoveryRefused('The leftover lock is not the one that was inspected');
    const adopted = join(this.mutex, 'recovery');
    try { mkdirSync(adopted, { mode: 0o700 }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new RecoveryRefused('Another recovery holds the leftover lock');
      throw error;
    }
    // Leave the lock in place on a mismatch: whoever changed the record may still be there.
    if (JSON.stringify(this.read()) !== JSON.stringify(expected)) { rmdirSync(adopted); throw new OwnershipConflict('Ownership changed'); }
    return this.commit(expected, next, () => { rmdirSync(adopted); rmdirSync(this.mutex); });
  }
}

export function inspectOwnership(directory: string) {
  statSync(directory);
  const file = new RecoverableOwnership(directory), record = file.read(), cutover = new CutoverFile(directory).read();
  return {
    phase: record?.phase ?? null, generation: record?.generation ?? null, owner: record?.owner?.id ?? null,
    compatibility: record?.owner?.compatibility ?? null, cutover: cutover?.phase ?? null, staleLock: file.lockToken(),
  };
}

/** Copies the whole data volume of one service, WAL files included, and verifies every copy. */
export async function backupVolume(directory: string, destination: string): Promise<{ manifest: string; files: number; bytes: number }> {
  const ownership = resolve(directory), data = dirname(ownership), target = resolve(destination);
  if (contains(data, target) || contains(target, data)) throw new RecoveryRefused('Keep the backup outside the data volume');
  const record = new OwnershipFile(ownership).read();
  if (!record) throw new RecoveryRefused('There is no ownership record to recover');
  mkdirSync(target, { mode: 0o700 }); // A new directory: never overwrite an earlier backup.
  const entries: Entry[] = [];
  for (const path of files(data)) {
    const from = join(data, path), to = join(target, 'data', path);
    mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
    copyFileSync(from, to, constants.COPYFILE_EXCL);
    syncPath(to); syncPath(dirname(to));
    const sha256 = await digest(to);
    if (sha256 !== await digest(from)) throw new RecoveryRefused(`A writer is still active: ${path} changed during the backup`);
    entries.push({ path, bytes: statSync(to).size, sha256 });
  }
  const manifest: Manifest = { version: 1, createdAt: new Date().toISOString(), record, files: entries };
  const file = join(target, 'manifest.json'), text = JSON.stringify(manifest, null, 2);
  const fd = openSync(file + '.tmp', 'wx', 0o600);
  try { writeFileSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(file + '.tmp', file); syncPath(target);
  return { manifest: createHash('sha256').update(text).digest('hex'), files: entries.length, bytes: entries.reduce((sum, entry) => sum + entry.bytes, 0) };
}

/** The backup is intact, belongs to this record, and the volume has not changed since it was taken. */
async function verifyBackup(ownership: string, backup: string, expected: Ownership): Promise<string> {
  const data = dirname(ownership), text = readFileSync(join(backup, 'manifest.json'), 'utf8'), manifest = JSON.parse(text) as Manifest;
  if (manifest.version !== 1 || JSON.stringify(manifest.record) !== JSON.stringify(expected)) throw new RecoveryRefused('The backup was taken for a different ownership record');
  const listed = manifest.files.filter(entry => !entry.path.startsWith(basename(ownership) + sep));
  if (JSON.stringify(listed.map(entry => entry.path).sort()) !== JSON.stringify(dataFiles(data, ownership)))
    throw new RecoveryRefused('Files on the data volume were added or removed after the backup; a writer may be active');
  for (const entry of manifest.files) {
    if (await digest(join(backup, 'data', entry.path)) !== entry.sha256) throw new RecoveryRefused(`The backup copy of ${entry.path} is damaged`);
  }
  for (const entry of listed) {
    if (await digest(join(data, entry.path)) !== entry.sha256) throw new RecoveryRefused(`${entry.path} changed after the backup; a writer may be active`);
  }
  return createHash('sha256').update(text).digest('hex');
}

export type RecoveryRequest = {
  directory: string; backup: string;
  expect: { generation: number; phase: string; owner: string };
  /** The operator's statement that every container and process using this volume is stopped. */
  writersStopped: boolean;
  staleLock?: string; allowFenced?: boolean; apply?: boolean;
  /** Test seam. Any answer from the recorded owner's address refuses the recovery. */
  probe?: (url: string) => Promise<boolean>;
};
/** Any HTTP answer counts: a listener at that address must be explained before recovering. */
async function answers(url: string): Promise<boolean> {
  try { await (await fetch(new URL('/_evumi/ready', url), { redirect: 'manual', signal: AbortSignal.timeout(2000) })).body?.cancel(); return true; }
  catch { return false; }
}

export async function recoverOwnership(request: RecoveryRequest): Promise<{ applied: boolean; from: { generation: number; phase: string }; generation: number }> {
  const directory = resolve(request.directory);
  statSync(directory);
  if (!request.writersStopped) throw new RecoveryRefused('Confirm that every writer on this volume is stopped');
  const file = new RecoverableOwnership(directory), record = file.read();
  if (!record) throw new RecoveryRefused('There is no ownership record to recover');
  const { expect } = request;
  if (record.generation !== expect.generation || record.phase !== expect.phase || (record.owner?.id ?? '') !== expect.owner)
    throw new RecoveryRefused(`The record is generation ${record.generation}, phase ${record.phase}; it does not match what you expected`);
  // A migration's fence is permanent. Undoing it here could revive a retired source.
  if (new CutoverFile(directory).read() || record.phase === 'paused' || record.phase === 'retired')
    throw new RecoveryRefused('A storage migration owns this record; use its own resume or rollback procedure');
  if (record.phase === 'vacant') throw new RecoveryRefused('The record is already vacant; start the service normally');
  if (record.phase === 'fenced' && !request.allowFenced)
    throw new RecoveryRefused('The writer was fenced because its database close was not confirmed; review it, then pass --allow-fenced');
  const lock = file.lockToken();
  if (lock && !request.staleLock) throw new RecoveryRefused('A mutation lock exists; confirm no process holds it and pass the inspected --stale-lock token');
  if (!lock && request.staleLock) throw new RecoveryRefused('The inspected lock is gone, so another process is active');
  if (await (request.probe ?? answers)(record.owner!.url)) throw new RecoveryRefused('Something answers at the recorded owner address; stop it first');
  const manifest = await verifyBackup(directory, resolve(request.backup), record);
  const from = { generation: record.generation, phase: record.phase };
  if (!request.apply) return { applied: false, from, generation: record.generation + 1 };
  const audit = (event: string) => {
    const fd = openSync(join(directory, 'recovery-audit.jsonl'), 'a', 0o600);
    try {
      writeFileSync(fd, JSON.stringify({ time: new Date().toISOString(), event, from, owner: shortId(record.owner?.id), to: { generation: from.generation + 1, phase: 'vacant' },
        backupManifest: manifest, adoptedLock: !!lock }) + '\n');
      fsyncSync(fd);
    } finally { closeSync(fd); }
    syncPath(directory);
  };
  audit('intent');
  const next = file.vacate(record, request.staleLock);
  audit('completed');
  return { applied: true, from, generation: next.generation };
}
