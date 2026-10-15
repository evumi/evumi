import { afterEach, expect, test } from 'bun:test';
import { Readable } from 'node:stream';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { readBundle, readCsv } from './reader';
import { schemas, type ImportChunk } from './schema';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive:true, force:true }); });
const filename = 'imported_visitors_20240101_20240131.csv';
const input = 'date,visitors,pageviews\n2024-01-01,9007199254740993,18446744073709551615\n';
const file = (name: string, content: string | Buffer) => {
  const dir = mkdtempSync(join(tmpdir(),'evumi-import-parser-')); dirs.push(dir);
  const path = join(dir,'upload'); writeFileSync(path,content); return { filename:name,path };
};
// Minimal stored ZIP fixtures with independent CRC calculation, including intentionally corrupt metadata.
function zip(members: { name:string; data:string; crc?:number; mode?:number; flags?:number }[]) {
  const locals: Buffer[] = [], central: Buffer[] = []; let offset = 0;
  for (const member of members) {
    const name = Buffer.from(member.name), data = Buffer.from(member.data); let crc = 0xffffffff;
    for (const byte of data) { crc ^= byte; for(let i=0;i<8;i++) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1; }
    crc = member.crc ?? ((crc ^ 0xffffffff) >>> 0);
    const head = Buffer.alloc(30); head.writeUInt32LE(0x04034b50); head.writeUInt16LE(20,4); head.writeUInt16LE(member.flags ?? 0,6);
    head.writeUInt32LE(crc,14); head.writeUInt32LE(data.length,18); head.writeUInt32LE(data.length,22); head.writeUInt16LE(name.length,26);
    const c = Buffer.alloc(46); c.writeUInt32LE(0x02014b50); c.writeUInt16LE(0x0314,4); c.writeUInt16LE(20,6); c.writeUInt16LE(member.flags ?? 0,8);
    c.writeUInt32LE(crc,16); c.writeUInt32LE(data.length,20); c.writeUInt32LE(data.length,24); c.writeUInt16LE(name.length,28);
    c.writeUInt32LE(((member.mode ?? 0x81a4) << 16) >>> 0,38); c.writeUInt32LE(offset,42);
    locals.push(head,name,data); central.push(c,name); offset += head.length+name.length+data.length;
  }
  const dir = Buffer.concat(central), end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50); end.writeUInt16LE(members.length,8); end.writeUInt16LE(members.length,10); end.writeUInt32LE(dir.length,12); end.writeUInt32LE(offset,16);
  return Buffer.concat([...locals,dir,end]);
}

test('all ten CE datasets retain fields, UInt64 precision, and explicit missing metrics', async () => {
  for (const [table, columns] of Object.entries(schemas)) {
    const keys = Object.keys(columns), values = Object.values(columns).map(kind=>kind==='date'?'2024-01-01':kind==='string'?'example':'1');
    const chunks: ImportChunk[] = [];
    const result = await readCsv(`${table}_20240101_20240131.csv`,Readable.from([keys.join(',')+'\n'+values.join(',')+'\n']),async c=>{chunks.push(c);});
    expect(result.rows).toBe(1); expect(chunks[0]!.rows[0]!.date).toBe('2024-01-01');
  }
  const chunks: ImportChunk[] = [];
  const result = await readCsv(filename,Readable.from([input]),async c=>{chunks.push(c);});
  expect(result.totals).toEqual({visitors:'9007199254740993',pageviews:'18446744073709551615',visits:null,visit_duration:null,bounces:null});
  expect(chunks[0]!.rows[0]!.visitors).toBe('9007199254740993');
  const empty = await readCsv(filename,Readable.from(['date,visitors\n']),async()=>{});
  expect(empty.totals.visitors).toBe('0'); expect(empty.totals.visits).toBeNull();
});

test('BOM, quoted newlines and split UTF-8 survive chunking with backpressure', async () => {
  const chunks: ImportChunk[] = [], bytes = Buffer.from('\ufeffdate,page,visitors\r\n2024-01-01,"/中文,\npath",1\r\n2024-01-02,"/quoted""path",2\r\n');
  const result = await readCsv('imported_pages_20240101_20240131.csv',Readable.from(Array.from(bytes,b=>Buffer.from([b]))),async c=>{chunks.push(c);},{chunkRows:1});
  expect(chunks.map(c=>c.offset)).toEqual([0,1]);
  expect(chunks[0]!.rows[0]!.page).toBe('/中文,\npath'); expect(chunks[1]!.rows[0]!.page).toBe('/quoted"path');
  expect(result.bytes).toBe(bytes.length); expect(result.totals.visitors).toBe('3');
});

test('reject malformed dates, counts, headers, oversized records and truncated UTF-8 without leaking row contents', async () => {
  for (const csv of ['date,date\n2024-01-01,2024-01-01','date,secret\n2024-01-01,sensitive','visitors\n1','date,visitors\n2024-02-01,1','date,visitors\n2024-01-01,-1','date,visitors\n2024-01-01,18446744073709551616','date,visitors\n2024-01-01,1.1','date,visitors\n2024-01-01,"sensitive','date,visitors\n2024-01-01,'+'9'.repeat(66000)]) {
    try { await readCsv(filename,Readable.from([csv]),async()=>{}); throw new Error('accepted invalid CSV'); }
    catch (error:any) { expect(error.status).toBe(422); expect(error.message).not.toContain('sensitive'); }
  }
  await expect(readCsv(filename,Readable.from([Buffer.concat([Buffer.from('date,visitors\n'),Buffer.from([0xe4,0xb8])])]),async()=>{})).rejects.toThrow('Invalid CSV');
  await expect(readCsv(filename,Readable.from([input]),async()=>{},{bytes:20})).rejects.toThrow('byte limit');
  await expect(readCsv(filename,Readable.from([input]),async()=>{},{rows:0})).rejects.toThrow('row limit');
});

test('CSV, gzip and ZIP produce the same fingerprint; limits cover the entire bundle', async () => {
  const plain = await readBundle([file(filename,input)],async()=>{});
  const gzip = await readBundle([file(filename+'.gz',gzipSync(input))],async()=>{});
  const archive = await readBundle([file('export.zip',zip([{name:'export/'+filename,data:input}]))],async()=>{});
  expect(gzip.sha256).toBe(plain.sha256); expect(archive.sha256).toBe(plain.sha256);
  expect(archive.files[0]!.crc32).toBe(plain.files[0]!.crc32);
  const other = 'imported_pages_20240101_20240131.csv';
  await expect(readBundle([file('export.zip',zip([{name:filename,data:input},{name:other,data:'date,pageviews\n2024-01-01,1\n'}]))],async()=>{},{rows:1})).rejects.toThrow('row limit');
  await expect(readBundle([file('export.zip',zip([{name:filename,data:input}]))],async()=>{},{bytes:20})).rejects.toThrow('byte limit');
  await expect(readBundle([file(filename,input)],async()=>{},{compressedBytes:20})).rejects.toThrow('upload byte limit');
});

test('ZIP rejects traversal, symlinks, encryption, duplicate names, CRC errors and malformed archives', async () => {
  const cases = [
    zip([{name:'../'+filename,data:input}]), zip([{name:filename,data:input,mode:0xa1ff}]),
    zip([{name:filename,data:input,flags:1}]), zip([{name:filename,data:input},{name:'nested/'+filename,data:input}]),
    zip([{name:filename,data:input,crc:0}]), Buffer.from('not a zip'),
  ];
  for (const buffer of cases) {
    await expect(readBundle([file('export.zip',buffer)],async()=>{})).rejects.toMatchObject({status:422});
  }
  await expect(readBundle([file('export.zip',zip([{name:filename,data:input}]))],async()=>{},{entries:0})).rejects.toThrow('too many members');
});
