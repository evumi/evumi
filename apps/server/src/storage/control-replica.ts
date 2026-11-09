import { Database } from 'bun:sqlite';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { listKeys, type ObjectStore } from '@evumi/shared/object-store';
import { GenerationBehind } from '@evumi/shared/lease';

type Pointer = { generation: number };
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/**
 * The control SQLite file is node-local; Litestream streams it to object storage. Each lease
 * generation replicates to its own path and CURRENT names the newest restorable one, so a stale
 * holder that keeps uploading can never overwrite what the next holder restores.
 */
export class ControlReplica {
  private child: ReturnType<typeof Bun.spawn> | undefined;
  private readonly work = mkdtempSync(join(tmpdir(), 'evumi-litestream-'));
  constructor(private readonly store: ObjectStore, private readonly dbPath: string, private readonly options: {
    bootstrap: boolean; binary?: string; syncInterval?: string; uploadTimeoutMs?: number; fetch?: typeof fetch;
  }) {}

  private generationPath(generation: number) { return this.store.key('control', `gen-${generation}`); }
  private pointer() { return this.store.client.file(this.store.key('control', 'CURRENT')); }

  async current(): Promise<Pointer | null> {
    return (await this.read())?.value ?? null;
  }
  private async read(): Promise<{ value: Pointer; etag: string } | null> {
    const file = this.pointer();
    if (!(await file.exists())) return null;
    const { etag } = await file.stat();
    const value = JSON.parse(await file.text()) as Pointer;
    if (!Number.isSafeInteger(value.generation) || value.generation < 1) throw new Error('Invalid control replica pointer');
    return { value, etag };
  }

  /**
   * Moves CURRENT forward only: a conditional write against the version just read, so a slower
   * older generation can never point it back at its own path.
   */
  private async advancePointer(generation: number, holds: () => boolean) {
    for (let attempt = 0; attempt < 5; attempt++) {
      const seen = await this.read();
      if (seen && seen.value.generation >= generation) throw new GenerationBehind(seen.value.generation);
      if (!holds()) throw new Error('Lease lost before the control replica was published');
      const url = this.store.client.presign(this.store.key('control', 'CURRENT'), { method: 'PUT', expiresIn: 60 });
      const response = await (this.options.fetch ?? fetch)(url, {
        method: 'PUT', body: JSON.stringify({ generation } satisfies Pointer),
        headers: { 'content-type': 'application/json', ...(seen ? { 'if-match': seen.etag } : { 'if-none-match': '*' }) },
      });
      await response.body?.cancel();
      if (response.ok) return;
      if (response.status !== 412 && response.status !== 409) throw new Error(`Control replica pointer write failed (${response.status})`);
    }
    throw new Error('Control replica pointer kept changing');
  }

  /** Restores the newest replica, starts replicating as `generation`, and proves it restorable. */
  async open(generation: number, holds: () => boolean = () => true, seed = false) {
    const current = await this.current();
    if (current && current.generation >= generation) throw new GenerationBehind(current.generation);
    // Another process already replicates as this generation (Redis lost the counter): skip it.
    if (await this.hasObjects(this.generationPath(generation) + '/')) throw new GenerationBehind(generation);
    if (seed && !existsSync(this.dbPath)) throw new Error('The source database is missing');
    if (current && !seed) {
      // A leftover local file may predate the last holder's writes; the replica is authoritative.
      this.removeLocal();
      await this.litestream(['restore', '-config', this.config(current.generation, this.dbPath), '-if-replica-exists', '-integrity-check', 'quick', '-o', this.dbPath, this.dbPath]);
      if (!existsSync(this.dbPath)) throw new Error('Control replica is missing; refusing to start with an empty database');
    } else if (!existsSync(this.dbPath)) {
      // Never start empty by accident: an absent pointer may mean wrong credentials or bucket.
      if (!this.options.bootstrap) throw new Error('No control replica and no local database; set EVUMI_LEASE_BOOTSTRAP=1 only for a new installation');
      const db = new Database(this.dbPath, { create: true });
      try { db.exec('PRAGMA journal_mode=WAL'); } finally { db.close(); }
    }
    // An existing local file without a pointer is the volume-mode database being seeded on upgrade.
    this.child = Bun.spawn([this.binary(), 'replicate', '-config', this.config(generation, this.dbPath)], {
      env: this.env(), stdin: 'ignore', stdout: 'inherit', stderr: 'inherit',
    });
    await this.verify(generation);
    await this.advancePointer(generation, holds);
    // Keep the previous generation as a fallback; older ones are unreachable.
    if (current) void this.prune(current.generation).catch(() => console.error('Unable to prune old control replica generations'));
  }

  /** Stream the live local source without ever restoring over its writable SQLite file. */
  async seed(generation: number) { await this.open(generation, () => true, true); }

  /** Stops writing first (the caller closed the database), then lets Litestream finish its last sync. */
  async close() {
    const child = this.child;
    this.child = undefined;
    if (child && child.exitCode !== null && child.exitCode !== 0) throw new Error('Litestream exited before final sync');
    if (child && child.exitCode === null) {
      child.kill('SIGTERM');
      const exited = await Promise.race([child.exited.then(() => true), delay(20_000).then(() => false)]);
      if (!exited) { child.kill('SIGKILL'); await child.exited; throw new Error('Litestream did not finish its final sync'); }
      if (child.exitCode !== 0) throw new Error('Litestream final sync failed');
    }
    rmSync(this.work, { recursive: true, force: true });
  }

  /** Waits until this generation's upload restores to a valid database. */
  private async verify(generation: number) {
    const deadline = Date.now() + (this.options.uploadTimeoutMs ?? 120_000);
    const probe = join(this.work, `verify-${generation}.sqlite`);
    while (Date.now() < deadline) {
      if (this.child?.exitCode !== null) throw new Error('Litestream exited before the first upload');
      rmSync(probe, { force: true });
      try {
        await this.litestream(['restore', '-config', this.config(generation, this.dbPath), '-if-replica-exists', '-integrity-check', 'quick', '-o', probe, this.dbPath]);
        if (existsSync(probe)) { rmSync(probe, { force: true }); return; }
      } catch { /* not uploaded yet */ }
      await delay(1000);
    }
    throw new Error('Control replica upload could not be verified in time');
  }

  private async hasObjects(prefix: string) {
    const page = await this.store.client.list({ prefix, maxKeys: 1 });
    return (page.contents?.length ?? 0) > 0;
  }

  private async prune(keep: number) {
    const root = this.store.key('control') + '/';
    for await (const { key } of listKeys(this.store.client, root)) {
      const match = /^gen-(\d+)\//.exec(key.slice(root.length));
      if (match && Number(match[1]) < keep) await this.store.client.delete(key);
    }
  }

  private removeLocal() {
    for (const suffix of ['', '-wal', '-shm']) rmSync(this.dbPath + suffix, { force: true });
    // Litestream's position for the old file must not follow the restored one.
    rmSync(join(dirname(this.dbPath), `.${basename(this.dbPath)}-litestream`), { recursive: true, force: true });
  }
  private binary() { return this.options.binary || 'litestream'; }
  /** Credentials reach Litestream through its environment only, never its config file or argv. */
  private env() {
    const { accessKeyId, secretAccessKey } = this.store.config;
    return { PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin', LITESTREAM_ACCESS_KEY_ID: accessKeyId, LITESTREAM_SECRET_ACCESS_KEY: secretAccessKey };
  }
  private config(generation: number, dbPath: string) {
    const { bucket, endpoint, region, useSsl } = this.store.config;
    const file = join(this.work, `litestream-${generation}.yml`);
    // JSON strings are valid YAML scalars, so no value can break the document structure.
    const q = JSON.stringify;
    writeFileSync(file, [
      'shutdown-sync-timeout: 15s',
      'dbs:',
      `  - path: ${q(dbPath)}`,
      '    replica:',
      '      type: s3',
      `      bucket: ${q(bucket)}`,
      `      path: ${q(this.generationPath(generation))}`,
      `      region: ${q(region)}`,
      ...(endpoint ? [`      endpoint: ${q(`${useSsl ? 'https' : 'http'}://${endpoint}`)}`, '      force-path-style: true'] : []),
      `      sync-interval: ${q(this.options.syncInterval || '1s')}`,
      '',
    ].join('\n'), { mode: 0o600 });
    return file;
  }
  private async litestream(args: string[]) {
    const child = Bun.spawn([this.binary(), ...args], { env: this.env(), stdin: 'ignore', stdout: 'ignore', stderr: 'pipe' });
    const code = await child.exited;
    // Litestream errors name paths and buckets, never credentials; still keep them out of exceptions.
    if (code !== 0) { await new Response(child.stderr).text().then(t => console.error(t.trim().split('\n').at(-1))); throw new Error(`litestream ${args[0]} failed`); }
  }
}
