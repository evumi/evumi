import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { parse } from 'csv-parse';
import { open, type ZipFile, type Entry } from 'yauzl';
import { HttpError } from '@evumi/shared';
import { metricColumns, parseFilename, validColumns, normalizeRow, type ImportChunk, type ParsedFile, type SourceFile } from './schema';

export const importLimits = { compressedBytes: 512 * 1024 * 1024, bytes: 2 * 1024 * 1024 * 1024, files: 100, entries: 128, rows: 10_000_000, chunkRows: 512, chunkBytes: 512 * 1024 };
type Limits = typeof importLimits;
type Emit = (chunk: ImportChunk) => Promise<void>;
const crcTable = Array.from({ length: 256 }, (_, i) => { let n = i; for (let j = 0; j < 8; j++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1; return n >>> 0; });

export async function readCsv(filename: string, source: Readable, emit: Emit, limits: Partial<Limits> = {}): Promise<ParsedFile> {
  const cap = { ...importLimits, ...limits }, meta = parseFilename(filename), hash = createHash('sha256'), utf8 = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0, rows = 0, crc = 0xffffffff, columns: string[] = [], chunk: ReturnType<typeof normalizeRow>[] = [], chunkBytes = 0;
  const totals: Record<string, bigint | null> = {};
  const tap = new Transform({ transform(data: Buffer, _encoding, done) {
    try {
      bytes += data.length;
      if (bytes > cap.bytes) throw new HttpError(413, 'Import exceeds uncompressed byte limit');
      utf8.decode(data, { stream: true }); hash.update(data);
      for (const byte of data) crc = crcTable[(crc ^ byte) & 255]! ^ (crc >>> 8);
      done(null, data);
    } catch (error) { done(error as Error); }
  }, flush(done) { try { utf8.decode(); done(); } catch (error) { done(error as Error); } } });
  const parser = parse({ bom: true, columns: header => { columns = validColumns(meta.dataset, header); return columns; }, max_record_size: 65536, skip_empty_lines: true });
  const abort = new AbortController();
  const flowing = pipeline(source, tap, parser, { signal: abort.signal });
  // Observe errors immediately, even while a database chunk is awaiting its serial gate.
  void flowing.catch(() => {});
  const flush = async () => {
    if (chunk.length) await emit({ file: { ...meta, columns }, offset: rows - chunk.length, rows: chunk });
    chunk = []; chunkBytes = 0;
  };
  try {
    for await (const input of parser) {
      if (rows >= cap.rows) throw new HttpError(413, 'Import exceeds row limit');
      const row = normalizeRow({ ...meta, columns }, input);
      rows++; chunk.push(row); chunkBytes += Buffer.byteLength(JSON.stringify(row));
      for (const column of metricColumns(meta.dataset)) {
        const value = row[column];
        if (value == null) totals[column] = null;
        else if (totals[column] !== null) totals[column] = (totals[column] || 0n) + BigInt(value);
      }
      if (chunk.length >= cap.chunkRows || chunkBytes >= cap.chunkBytes) await flush();
    }
    await flowing; await flush();
    if (!columns.length) throw new HttpError(422, 'CSV has no header');
    // Missing columns remain unavailable even for empty, valid CSV files.
    for (const column of metricColumns(meta.dataset))
      if (!Object.hasOwn(totals, column)) totals[column] = columns.includes(column) ? 0n : null;
    return { ...meta, columns, sha256: hash.digest('hex'), crc32: (crc ^ 0xffffffff) >>> 0, rows, bytes, totals: Object.fromEntries(Object.entries(totals).map(([k, v]) => [k, v === null ? null : v.toString()])) };
  } catch (error) {
    abort.abort(error); source.destroy(); tap.destroy(); parser.destroy(); await flowing.catch(() => {});
    if (error instanceof HttpError) throw error;
    // csv-parse errors can contain an entire record. Keep untrusted row contents out of logs/API errors.
    throw new HttpError(422, `Invalid CSV near record ${rows + 1}`);
  }
}

/**
 * Opens every CSV in the uploaded sources (plain .csv, .csv.gz, or the .csv members of a ZIP)
 * and hands each one to `read` as a stream. ZIP members are never extracted to disk; unsafe
 * paths, encrypted or special members and oversized archives are rejected. `accept` validates a
 * member name before it is opened: it throws to reject the upload or returns false to skip it.
 */
export async function walkSources(sources: SourceFile[], cap: Pick<Limits, 'compressedBytes' | 'bytes' | 'entries'>, handlers: {
  accept: (filename: string) => boolean | void;
  read: (filename: string, stream: Readable, expectedCrc?: number) => Promise<void>;
  /** Uncompressed bytes read so far, for the declared-size check of the next ZIP. */
  bytes: () => number;
}) {
  let compressed = 0;
  for (const source of sources) {
    const info = await stat(source.path); compressed += info.size;
    if (!info.isFile() || compressed > cap.compressedBytes) throw new HttpError(413, 'Import exceeds upload byte limit');
    if (/\.zip$/i.test(source.filename)) {
      const zip = await new Promise<ZipFile>((resolve, reject) => open(source.path, { lazyEntries: true, autoClose: false, validateEntrySizes: true, strictFileNames: true }, (error, value) => error ? reject(new HttpError(422, 'Invalid ZIP archive')) : resolve(value!)));
      let stream: Readable | undefined, zipError: Error | undefined, entries = 0, declared = 0;
      const previousBytes = handlers.bytes();
      zip.on('error', error => { zipError = error; stream?.destroy(error); });
      try {
        for (;;) {
          if (zipError) throw zipError;
          const entry = await new Promise<Entry | null>((resolve, reject) => {
            const clean = () => { zip.off('entry', item); zip.off('end', end); zip.off('error', error); };
            const item = (value: Entry) => { clean(); resolve(value); }, end = () => { clean(); resolve(null); }, error = (e: Error) => { clean(); reject(e); };
            zip.once('entry', item); zip.once('end', end); zip.once('error', error); zip.readEntry();
          });
          if (!entry) break;
          if (++entries > cap.entries) throw new HttpError(413, 'ZIP has too many members');
          if (entry.fileName.startsWith('/') || entry.fileName.includes('\\') || entry.fileName.split('/').some(p => p === '..' || p === '.') || entry.fileName.length > 300)
            throw new HttpError(422, 'Unsafe ZIP member path');
          const mode = (entry.externalFileAttributes >>> 16) & 0xf000;
          if (entry.generalPurposeBitFlag & 1 || (mode && mode !== 0x8000 && mode !== 0x4000)) throw new HttpError(422, 'Encrypted or non-file ZIP members are not supported');
          if (entry.fileName.endsWith('/')) continue;
          declared += entry.uncompressedSize;
          if (declared + previousBytes > cap.bytes) throw new HttpError(413, 'ZIP exceeds uncompressed byte limit');
          const filename = entry.fileName.split('/').pop()!;
          if (handlers.accept(filename) === false) { declared -= entry.uncompressedSize; continue; }
          stream = await new Promise<Readable>((resolve, reject) => zip.openReadStream(entry, (error, value) => error ? reject(error) : resolve(value!)));
          await handlers.read(filename, stream, entry.crc32); stream = undefined;
        }
      } catch (error) {
        if (error instanceof HttpError) throw error;
        throw new HttpError(422, 'Invalid ZIP archive');
      } finally { stream?.destroy(); zip.close(); }
    } else if (/\.csv\.gz$/i.test(source.filename)) {
      const filename = source.filename.slice(0, -3);
      if (handlers.accept(filename) === false) continue;
      const raw = createReadStream(source.path, { highWaterMark: 64 * 1024 }), gunzip = createGunzip();
      const abort = new AbortController();
      const flowing = pipeline(raw, gunzip, { signal:abort.signal }); void flowing.catch(() => {});
      try { await handlers.read(filename, gunzip); await flowing; }
      finally { abort.abort(); raw.destroy(); gunzip.destroy(); await flowing.catch(() => {}); }
    } else {
      if (handlers.accept(source.filename) === false) continue;
      await handlers.read(source.filename, createReadStream(source.path, { highWaterMark: 64 * 1024 }));
    }
  }
}

export async function readBundle(sources: SourceFile[], emit: Emit, limits: Partial<Limits> = {}): Promise<{ files: ParsedFile[]; sha256: string; bytes: number; rows: number }> {
  const cap = { ...importLimits, ...limits }, files: ParsedFile[] = [], seen = new Set<string>();
  let bytes = 0, rows = 0;
  if (!sources.length || sources.length > cap.files) throw new HttpError(422, 'Invalid number of import files');
  const read = async (filename: string, stream: Readable, expectedCrc?: number) => {
    if (seen.has(filename) || files.length >= cap.files) { stream.destroy(); throw new HttpError(422, 'Duplicate filename or too many import files'); }
    seen.add(filename);
    const file = await readCsv(filename, stream, emit, { ...cap, bytes: cap.bytes - bytes, rows: cap.rows - rows });
    if (expectedCrc !== undefined && file.crc32 !== expectedCrc) throw new HttpError(422, 'ZIP member checksum mismatch');
    files.push(file); bytes += file.bytes; rows += file.rows;
  };
  await walkSources(sources, cap, { accept: filename => { parseFilename(filename); }, read, bytes: () => bytes });
  if (!files.length) throw new HttpError(422, 'Archive contains no analytics CSV files');
  const sha256 = createHash('sha256').update(JSON.stringify(files.map(f => [f.filename, f.sha256]).sort((a,b) => a[0]!.localeCompare(b[0]!)))).digest('hex');
  return { files, sha256, bytes, rows };
}
