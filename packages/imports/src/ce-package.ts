import { ceConfigRules } from './ce-config';
import { constants } from 'node:fs';
import { open, mkdir, lstat, readFile, rename, unlink, readdir } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { ceFormat, ceVersion, ceLimits, ceTables, ceFilename, canonical, sha, uint64, snapshotId, fail, validateTable, validPartition, validateCeRow, type CeManifest, type CeFile, type CePartition, type CeTable, type CeConfig } from './ce-schema';
import type { CeSource } from './ce-source';

const semantics: CeManifest['semantics'] = { sessions: 'FINAL', partitionTime: 'UTC', eventOrder: 'timestamp-only', identity: 'snapshot-file-row' };
async function syncDir(dir: string) { const handle = await open(dir, 'r'); try { await handle.sync(); } finally { await handle.close(); } }
async function atomicJson(dir: string, filename: string, value: unknown) {
  const content = canonical(value) + '\n';
  if (Buffer.byteLength(content) > (filename === 'config.json' ? ceLimits.configBytes : ceLimits.manifestBytes)) fail('CE package metadata exceeds byte limit');
  const temp = join(dir, '.' + randomUUID() + '.tmp');
  const handle = await open(temp, 'wx', 0o600);
  try { await handle.writeFile(content); await handle.sync(); } finally { await handle.close(); }
  await rename(temp, join(dir, filename)); await syncDir(dir);
  return { bytes: Buffer.byteLength(content), sha256: sha(content) };
}
async function smallFile(path: string, max: number) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try { const stat = await handle.stat(); if (!stat.isFile() || stat.size > max) fail('Invalid CE package metadata file'); return await handle.readFile('utf8'); }
  finally { await handle.close(); }
}
function json(content: string): any { try { return JSON.parse(content); } catch { fail('Invalid CE package JSON'); } }
async function safeRoot(root: string) {
  const dir = resolve(root), stat = await lstat(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) fail('CE package root must be a real directory');
  return dir;
}
export async function* fileBytes(path: string) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try { if (!(await handle.stat()).isFile()) fail('CE package entry must be a regular file'); for await (const chunk of handle.createReadStream({ autoClose: false, highWaterMark: 65536 })) yield chunk as Buffer; }
  finally { await handle.close(); }
}
/** Streaming, bounded parser also used to verify saved files before reuse. */
export async function inspectCeRows(t: CeTable, p: CePartition, input: AsyncIterable<Uint8Array>, write?: (bytes: Uint8Array) => Promise<void>, onRow?: (row: Record<string, unknown>, index: number) => Promise<void>) {
  const hash = createHash('sha256'), decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0, rows = 0, pending = Buffer.alloc(0), previousSession: string | undefined;
  for await (const chunk of input) {
    bytes += chunk.length;
    if (bytes > ceLimits.fileBytes) fail('CE partition exceeds file byte limit');
    hash.update(chunk);
    // Incoming network chunks need not respect row boundaries. Process before retaining a partial row.
    const buffer = pending.length ? Buffer.concat([pending, chunk]) : Buffer.from(chunk);
    let start = 0;
    for (let at = buffer.indexOf(10, start); at !== -1; at = buffer.indexOf(10, start)) {
      if (at - start > ceLimits.recordBytes || at === start) fail('Invalid or oversized CE record');
      let value: unknown;
      try { value = JSON.parse(decoder.decode(buffer.subarray(start, at))); } catch { fail('Invalid CE NDJSON or UTF-8'); }
      const record = validateCeRow(t, p, value);
      if (t.name === 'sessions_v2') {
        const key = `${record.user_id}\n${record.session_id}`;
        if (key === previousSession) fail('CE session has multiple effective positive versions');
        if (previousSession) {
          const [user, session] = previousSession.split('\n');
          if (BigInt(record.user_id as string) < BigInt(user!) || (record.user_id === user && BigInt(record.session_id as string) < BigInt(session!))) fail('CE sessions are not in canonical identity order');
        }
        previousSession = key;
      }
      rows++; if (rows > p.rows || rows > ceLimits.rowsPerFile) fail('CE partition row count changed');
      if (onRow) await onRow(record, rows - 1);
      start = at + 1;
    }
    pending = Buffer.from(buffer.subarray(start));
    if (pending.length > ceLimits.recordBytes) fail('CE record exceeds byte limit');
    await write?.(chunk);
  }
  if (pending.length || rows !== p.rows) fail('CE stream is truncated or row count changed');
  return { rows, bytes, sha256: hash.digest('hex') };
}
export function validCeManifest(input: unknown): CeManifest {
  if (!input || typeof input !== 'object') fail('Invalid CE manifest');
  const m = input as CeManifest;
  if (m.format !== ceFormat || m.version !== ceVersion || !['exporting', 'complete'].includes(m.state) || canonical(m.semantics) !== canonical(semantics)) fail('Unsupported CE manifest format or semantics');
  snapshotId(m.snapshotId);
  if (!Array.isArray(m.siteIds) || !m.siteIds.length || m.siteIds.length > 100 || new Set(m.siteIds).size !== m.siteIds.length || m.siteIds.some(id => uint64(id) === '0')) fail('Invalid CE selected sites');
  if (!/^[a-f0-9]{64}$/.test(m.sourceFingerprint) || typeof m.createdAt !== 'string' || !Number.isFinite(Date.parse(m.createdAt))) fail('Invalid CE source fingerprint');
  if (!Array.isArray(m.tables) || m.tables.length !== ceTables.length || new Set(m.tables.map(t => t.name)).size !== ceTables.length) fail('Incomplete CE table inventory');
  m.tables.forEach(validateTable);
  if (!m.config || m.config.filename !== 'config.json' || !/^[a-f0-9]{64}$/.test(m.config.sha256) || !Number.isSafeInteger(m.config.bytes) || m.config.bytes < 1 || m.config.bytes > ceLimits.configBytes) fail('Invalid CE configuration descriptor');
  if (!Array.isArray(m.partitions) || m.partitions.length > ceLimits.files || !Array.isArray(m.files) || m.files.length > m.partitions.length) fail('Invalid CE partition inventory');
  const partitions = new Map<string, CePartition>();
  for (const p of m.partitions) { validPartition(p); if (!m.siteIds.includes(p.siteId) || partitions.has(ceFilename(p))) fail('Duplicate or unauthorized CE partition'); partitions.set(ceFilename(p), p); }
  const names = new Set<string>(); let bytes = m.config.bytes;
  for (const f of m.files) {
    validPartition(f);
    if (f.filename !== ceFilename(f) || names.has(f.filename) || partitions.get(f.filename)?.rows !== f.rows || !/^[a-f0-9]{64}$/.test(f.sha256) || !Number.isSafeInteger(f.bytes) || f.bytes < 1 || f.bytes > ceLimits.fileBytes) fail('Invalid CE file descriptor');
    names.add(f.filename); bytes += f.bytes;
  }
  if (bytes > ceLimits.totalBytes || (m.state === 'complete' && m.files.length !== m.partitions.length)) fail('Incomplete or oversized CE package');
  return m;
}
export function validConfig(c: CeConfig, siteIds: string[]) {
  if (!c || typeof c !== 'object' || Array.isArray(c) || Object.keys(c).some(k => !['tables','missingTables','missingColumns','rotationRequired'].includes(k))) fail('Invalid CE configuration');
  let count = 0;
  for (const [table, rows] of Object.entries(c.tables ?? {})) {
    const rule = Object.hasOwn(ceConfigRules, table) ? ceConfigRules[table] : undefined;
    if (!rule || !Array.isArray(rows)) fail('Unknown CE configuration table');
    for (const row of rows) {
      if (!row || typeof row !== 'object' || Array.isArray(row) || Object.keys(row).some(k => !rule.fields.includes(k))) fail('Unknown CE configuration column');
      if (++count > ceLimits.configRows || Buffer.byteLength(canonical(row)) > ceLimits.recordBytes) fail('CE configuration exceeds record limit');
      if (Object.entries(row).some(([k,v]) => {
        if ((k !== 'id' && !k.endsWith('_id')) || v == null) return false;
        if (typeof v !== 'string') return true;
        if (k === 'id' && table === 'tracker_script_configuration') return !v.length || v.length > 128 || /[\x00-\x1f]/.test(v);
        if (k === 'id' && table.startsWith('shield_rules_')) return !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(v);
        return !/^[0-9]{1,20}$/.test(v);
      })) fail('CE configuration IDs must preserve their source string type');
    }
  }

  if (!c || !c.tables || !Array.isArray(c.tables.sites) || c.tables.sites.length !== siteIds.length || new Set(c.tables.sites.map(s => s.id)).size !== siteIds.length || c.tables.sites.some(s => !siteIds.includes(s.id as string))) fail('CE config site inventory does not match');
  if (!Array.isArray(c.missingTables) || c.missingTables.some(t => typeof t !== 'string' || !Object.hasOwn(ceConfigRules,t)) || !Array.isArray(c.rotationRequired) || c.rotationRequired.some(t => typeof t !== 'string' || t.length > 2000) || !c.missingColumns || typeof c.missingColumns !== 'object' || Array.isArray(c.missingColumns) || Object.entries(c.missingColumns).some(([table, columns]) => !Object.hasOwn(ceConfigRules,table) || !Array.isArray(columns) || columns.some(c => typeof c !== 'string' || !ceConfigRules[table]!.fields.includes(c)))) fail('Invalid CE configuration metadata');
}
async function checkConfig(dir: string, m: CeManifest) {
  const text = await smallFile(join(dir, m.config.filename), ceLimits.configBytes);
  if (Buffer.byteLength(text) !== m.config.bytes || sha(text) !== m.config.sha256) fail('CE configuration checksum mismatch');
  const config = json(text) as CeConfig; validConfig(config, m.siteIds); return config;
}
async function checkFile(dir: string, m: CeManifest, f: CeFile) {
  const t = m.tables.find(t => t.name === f.table)!;
  const actual = await inspectCeRows(t, f, fileBytes(join(dir, f.filename)));
  if (actual.sha256 !== f.sha256 || actual.bytes !== f.bytes) fail('CE partition checksum mismatch');
}
/** Verification never connects to a database and never changes the package. */
export async function readCePackageHeader(root: string) {
  const dir = await safeRoot(root), raw = await smallFile(join(dir, 'manifest.json'), ceLimits.manifestBytes), m = validCeManifest(json(raw));
  if (m.state !== 'complete') fail('CE package export is not complete');
  const checksum = (await smallFile(join(dir, 'manifest.sha256'), 128)).trim();
  if (sha(raw) !== checksum) fail('CE manifest checksum mismatch');
  const config = await checkConfig(dir, m);
  const allowed = new Set(['manifest.json', 'manifest.sha256', 'config.json', ...m.files.map(f => f.filename)]);
  if ((await readdir(dir)).some(file => !allowed.has(file))) fail('CE package contains unexpected files or an active export lock');
  return { directory: dir, manifest: m, config, checksum };
}
export async function verifyCePackage(root: string, onFile?: (completed: number, total: number) => void) {
  const { directory: dir, manifest: m, config } = await readCePackageHeader(root);
  let completed = 0, bytes = m.config.bytes, rows = 0;
  for (const f of m.files) { await checkFile(dir, m, f); bytes += f.bytes; rows += f.rows; onFile?.(++completed, m.files.length); }
  return { manifest: m, config, rows, bytes };
}
export async function exportCePackage(options: { source: CeSource; directory: string; snapshotId: string; siteIds: string[]; frozenSnapshot: boolean; version: string; onProgress?: (data: { completed: number; total: number; rows: number }) => void }) {
  if (options.frozenSnapshot !== true || options.version !== ceVersion) fail('Export requires a frozen CE v3.2.1 snapshot; live databases are not supported');
  const id = snapshotId(options.snapshotId), siteIds = [...new Set(options.siteIds.map(uint64))].sort((a, b) => BigInt(a) < BigInt(b) ? -1 : 1);
  if (!siteIds.length || siteIds.length > 100 || siteIds.includes('0')) fail('Select 1–100 CE site IDs');
  await mkdir(resolve(options.directory), { recursive: true, mode: 0o700 });
  const dir = await safeRoot(options.directory), lock = join(dir, '.export.lock');
  let lockHandle;
  try { lockHandle = await open(lock, 'wx', 0o600); } catch { fail('CE export is already locked; after a crash, confirm its recorded process has stopped before removing .export.lock'); }
  try {
    await lockHandle.writeFile(canonical({ pid: process.pid, host: hostname(), startedAt: new Date().toISOString() })); await lockHandle.sync();
    const source = await options.source.inspect(), config = await options.source.config(siteIds);
    source.tables.forEach(validateTable); validConfig(config, siteIds);
    const configText = canonical(config) + '\n';
    if (Buffer.byteLength(configText) > ceLimits.configBytes) fail('CE configuration exceeds byte limit');
    const names = await readdir(dir);
    let m: CeManifest;
    if (names.includes('manifest.json')) {
      m = validCeManifest(json(await smallFile(join(dir, 'manifest.json'), ceLimits.manifestBytes)));
      if (m.snapshotId !== id || canonical(m.siteIds) !== canonical(siteIds) || m.sourceFingerprint !== source.fingerprint || canonical(m.tables) !== canonical(source.tables) || m.config.sha256 !== sha(configText)) fail('CE snapshot changed or belongs to another export; create a new package from a frozen snapshot');
      await checkConfig(dir, m);
      // Completed files are verified before reuse; corrupt bytes never get silently overwritten.
      for (const f of m.files) await checkFile(dir, m, f);
    } else {
      if (names.some(n => n !== '.export.lock' && n !== 'config.json' && !/^\.[a-f0-9-]+\.tmp$/.test(n))) fail('Choose an empty CE export directory');
      const partitions = await options.source.partitions(source.tables, siteIds);
      const configFile = await atomicJson(dir, 'config.json', config);
      m = { format: ceFormat, version: ceVersion, snapshotId: id, state: 'exporting', createdAt: new Date().toISOString(), siteIds, sourceFingerprint: source.fingerprint, tables: source.tables, partitions, files: [], config: { filename: 'config.json', ...configFile }, semantics };
      validCeManifest(m);
      const estimated = { ...m, files: partitions.map(p => ({ ...p, filename: ceFilename(p), bytes: ceLimits.fileBytes, sha256: '0'.repeat(64) })) };
      if (Buffer.byteLength(canonical(estimated)) + 1 > ceLimits.manifestBytes) fail('Too many CE partitions for a manifest; export fewer sites');
      await atomicJson(dir, 'manifest.json', m);
    }
    // Only our own known temporary files may be removed during recovery. Never follow links.
    const expected = new Set(['manifest.json', 'manifest.sha256', 'config.json', '.export.lock', ...m.partitions.flatMap(p => [ceFilename(p), ceFilename(p) + '.partial'])]);
    for (const name of await readdir(dir)) {
      if (/^\.[a-f0-9-]+\.tmp$/.test(name)) await unlink(join(dir, name));
      else if (!expected.has(name)) fail('Unexpected file in CE export directory');
    }
    let bytes = m.config.bytes + m.files.reduce((n, f) => n + f.bytes, 0);
    for (const p of m.partitions) {
      const filename = ceFilename(p);
      if (m.files.some(f => f.filename === filename)) continue;
      const t = m.tables.find(t => t.name === p.table)!, temp = join(dir, filename + '.partial');
      // An uncommitted file is regenerated from the unchanged snapshot, never appended.
      await unlink(temp).catch(e => { if (e.code !== 'ENOENT') throw e; });
      const handle = await open(temp, 'wx', 0o600);
      let data;
      try {
        data = await inspectCeRows(t, p, options.source.rows(t, p), async chunk => {
          if (bytes + chunk.length > ceLimits.totalBytes) fail('CE package exceeds total byte limit');
          bytes += chunk.length;
          for (let at = 0; at < chunk.length;) { const result = await handle.write(chunk, at, chunk.length - at); if (!result.bytesWritten) fail('CE export disk write stopped'); at += result.bytesWritten; }
        });
        await handle.sync();
      } finally { await handle.close(); }
      await rename(temp, join(dir, filename)); await syncDir(dir);
      m.files.push({ ...p, filename, ...data });
      await atomicJson(dir, 'manifest.json', m);
      options.onProgress?.({ completed: m.files.length, total: m.partitions.length, rows: m.files.reduce((n, f) => n + f.rows, 0) });
    }
    const after = await options.source.inspect(), afterConfig = await options.source.config(siteIds);
    if (after.fingerprint !== m.sourceFingerprint || sha(canonical(afterConfig) + '\n') !== m.config.sha256) fail('CE source changed during export; package remains unpublished');
    m.state = 'complete';
    const digest = await atomicJson(dir, 'manifest.json', m), check = await open(join(dir, 'manifest.sha256'), constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o600);
    try { await check.writeFile(digest.sha256 + '\n'); await check.sync(); } finally { await check.close(); }
    await syncDir(dir); return m;
  } finally { await lockHandle.close(); await unlink(lock); }
}
