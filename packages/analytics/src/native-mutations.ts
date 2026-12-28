import type { DuckDBConnection, DuckDBValue } from '@duckdb/node-api';
import { HttpError } from '@evumi/shared';
import { attributionColumns, eventTypes, sessionTypes, writeNativeRows } from './ingest-batch';
import { classifyAcquisitionChannel } from './report-sql';
const utmMediumIndex = attributionColumns.indexOf('utm_medium');

type Row = Record<string, any>;
export type NativeMutation =
  | { kind: 'events' | 'sessions'; rows: Row[] }
  | { kind: 'merge-session'; into: string; from: string; site: string }
  | { kind: 'attribution'; session: string; source: string; values: DuckDBValue[] }
  | { kind: 'batch'; id: string; at: number; written: number }
  | { kind: 'bots'; cutoff: number; rows: Row[]; detectors: Row[]; crawls?: Row[] };

export const MAX_FRAME_BYTES = 4 * 1024 * 1024;
const bad = (): never => { throw new HttpError(422, 'Invalid native migration mutations'); };
const id = (x: unknown) => typeof x === 'string' && x.length > 0 && x.length <= 200;
const integer = (x: unknown) => Number.isSafeInteger(x) && (x as number) >= 0;
const fields = (x: Row, keys: string[]) => Object.keys(x).every(k => keys.includes(k)) && keys.every(k => k in x);
function validRows(rows: unknown, types: Record<string, string>) {
  if (!Array.isArray(rows) || rows.length > 128) bad();
  for (const r of rows as Row[]) {
    if (!r || typeof r !== 'object' || !id(r.id) || !fields(r, Object.keys(types))) bad();
    for (const [key, type] of Object.entries(types)) {
      const v = r[key]; if (v === null) continue;
      if (type === 'JSON') continue;
      if (type === 'VARCHAR' ? typeof v !== 'string' : type === 'BOOLEAN' ? typeof v !== 'boolean'
        : typeof v !== 'number' && !(typeof v === 'string' && /^-?\d+(?:\.\d+)?$/.test(v))) bad();
    }
  }
}
export function validateMutations(input: unknown): NativeMutation[] {
  if (!Array.isArray(input) || input.length > 1024 || Buffer.byteLength(JSON.stringify(input)) > MAX_FRAME_BYTES) bad();
  for (const m of input as NativeMutation[]) {
    if (!m || typeof m !== 'object') bad();
    switch (m.kind) {
      case 'events': case 'sessions': validRows(m.rows, m.kind === 'events' ? eventTypes : sessionTypes); break;
      case 'merge-session': if (![m.into,m.from,m.site].every(id) || m.into === m.from) bad(); break;
      case 'attribution':
        if (!id(m.session) || typeof m.source !== 'string' || !Array.isArray(m.values) || m.values.length !== attributionColumns.length
          || m.values.some(x => x !== null && !['string','number','boolean'].includes(typeof x))) bad();
        break;
      case 'batch': if (!id(m.id) || !integer(m.at) || !integer(m.written) || m.written > 65536) bad(); break;
      case 'bots':
        if (!integer(m.cutoff)) bad();
        validRows(m.rows, botTypes); validRows(m.detectors, {id:'VARCHAR',detector:'VARCHAR'}); validRows(m.crawls ?? [], crawlTypes); break;
      default: bad();
    }
  }
  return input as NativeMutation[];
}
const crawlTypes = { id:'VARCHAR',status:'BIGINT',bytes:'BIGINT',purpose:'VARCHAR',operator:'VARCHAR',verified:'BOOLEAN' };
const botTypes = { id:'VARCHAR',site_id:'VARCHAR',received_at:'BIGINT',name:'VARCHAR',hostname:'VARCHAR',pathname:'VARCHAR',bot:'VARCHAR',category:'VARCHAR' };
export async function applyMutations(c: DuckDBConnection, db: string, mutations: NativeMutation[]) {
  for (const m of mutations) {
    switch (m.kind) {
      case 'events': await writeNativeRows(c, db, 'events', eventTypes, m.rows); break;
      case 'sessions':
        if (m.rows.length) {
          const ids = m.rows.map(r => r.id);
          const minStartedAt = m.rows.reduce((min, r) => {
            const v = BigInt(r.started_at);
            return v < min ? v : min;
          }, BigInt(m.rows[0]!.started_at));
          await c.run(`DELETE FROM ${db}.sessions WHERE last_at>=? AND id IN (${ids.map(() => '?').join(',')})`, [minStartedAt, ...ids]);
          await writeNativeRows(c, db, 'sessions', sessionTypes, m.rows, false);
        }
        break;
      case 'merge-session':
        await c.run(`UPDATE ${db}.events SET session_id=? WHERE session_id=? AND site_id=?`,[m.into,m.from,m.site]);
        await c.run(`DELETE FROM ${db}.sessions WHERE id=? AND site_id=?`,[m.from,m.site]); break;
      case 'attribution': {
        const rawUtmMedium = utmMediumIndex >= 0 ? m.values[utmMediumIndex] : null;
        const channel = classifyAcquisitionChannel(
          typeof rawUtmMedium === 'string' ? rawUtmMedium : null,
          m.source,
        );
        await c.run(
          `UPDATE ${db}.events SET source=?,acquisition_channel=?,${attributionColumns.map(x=>`${x}=?`).join(',')} WHERE session_id=?`,
          [m.source, channel, ...m.values, m.session],
        );
        break;
      }
      case 'batch': await c.run(`INSERT INTO ${db}.ingest_batches VALUES (?,?,?)`,[m.id,BigInt(m.at),m.written]); break;
      case 'bots':
        await c.run(`DELETE FROM ${db}.bot_events WHERE received_at<?`,[BigInt(m.cutoff)]);
        await c.run(`DELETE FROM ${db}.bot_event_detectors d WHERE NOT EXISTS (SELECT 1 FROM ${db}.bot_events b WHERE b.id=d.id)`);
        await c.run(`DELETE FROM ${db}.bot_event_crawls d WHERE NOT EXISTS (SELECT 1 FROM ${db}.bot_events b WHERE b.id=d.id)`);
        for (const [table,types,data] of [['bot_events',botTypes,m.rows],['bot_event_detectors',{id:'VARCHAR',detector:'VARCHAR'},m.detectors],['bot_event_crawls',crawlTypes,m.crawls ?? []]] as const) {
          if (!data.length) continue;
          await c.run(`INSERT INTO ${db}.${table} (${Object.keys(types).join(',')}) SELECT r.* FROM (SELECT unnest(from_json(?, ?)) r) ON CONFLICT DO NOTHING`,[JSON.stringify(data),JSON.stringify([types])]);
        }
        break;
    }
  }
}
