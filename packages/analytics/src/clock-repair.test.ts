import { afterEach, expect, test } from 'bun:test';
import { DuckDBInstance, type DuckDBConnection } from '@duckdb/node-api';
import { repairClock } from './clock-repair';

let instance: DuckDBInstance, connection: DuckDBConnection;
const day = Date.UTC(2026, 0, 1);
const q = { teamId:'team', siteId:'site', timezone:'UTC', start:day+3600000, end:day+7200000 };
const input = { id:'boot-clock', offsetMs:635000, uncertaintyMs:5000, evidence:'Independent clock anchors bound the post-boot offset to 630–640 seconds.' };
const time = day+6600000; // 01:50 -> 02:00:35, safely beyond the uncertainty interval.
async function rows(sql:string) { return (await connection.runAndReadAll(sql)).getRowObjectsJson() as any[]; }
async function setup() {
  instance = await DuckDBInstance.create(':memory:'); connection = await instance.connect();
  await connection.run(`CREATE TABLE events(id VARCHAR,site_id VARCHAR,source_id VARCHAR,session_id VARCHAR,received_at BIGINT,name VARCHAR);
    CREATE TABLE sessions(id VARCHAR,site_id VARCHAR,started_at BIGINT,last_at BIGINT,last_behavior_at BIGINT);
    CREATE TABLE bot_events(id VARCHAR,site_id VARCHAR,received_at BIGINT);`);
  for (const [id,site,source,session,stamp] of [
    ['one','site','native','s',time], ['two','site','native','s',time+1000],
    ['import','site','plausible','import-s',time], ['other','other','native','other-s',time],
    ['earlier','site','native','early-s',day+1000], ['later','site','native','late-s',day+10800000],
  ] as const) await connection.run('INSERT INTO events VALUES (?,?,?,?,?,?)',[id,site,source,session,stamp,'pageview']);
  await connection.run('INSERT INTO sessions VALUES (?,?,?,?,?)',['s','site',time,time+1000,time+1000]);
  await connection.run('INSERT INTO bot_events VALUES (?,?,?)',['b','site',time]);
}
afterEach(() => { connection?.closeSync(); instance?.closeSync(); });

test('clock repair previews, preserves counts and unrelated sources, audits originals and survives retry', async () => {
  await setup();
  const before=await rows('SELECT * FROM events ORDER BY id');
  const preview=await repairClock(connection,'main',q,input);
  expect(preview).toMatchObject({applied:false,events:2,sessions:1,bots:1});
  expect(await rows('SELECT * FROM events ORDER BY id')).toEqual(before);
  await repairClock(connection,'main',q,{...input,apply:true,expectedDigest:preview.digest});
  const after=await rows('SELECT * FROM events ORDER BY id');
  expect(after).toHaveLength(before.length);
  for (let i=0;i<before.length;i++) expect(after[i]).toEqual({...before[i],received_at:String(Number(before[i].received_at)+(['one','two'].includes(before[i].id)?input.offsetMs:0))});
  const session=(await rows('SELECT * FROM sessions'))[0];
  expect(Number(session.started_at)).toBe(time+input.offsetMs);
  expect(Number(session.last_behavior_at)-Number(session.started_at)).toBe(1000);
  expect(Number((await rows('SELECT * FROM bot_events'))[0].received_at)).toBe(time+input.offsetMs);
  expect(await rows('SELECT * FROM clock_repair_rows')).toHaveLength(4);
  expect(await repairClock(connection,'main',q,{...input,apply:true})).toMatchObject({alreadyApplied:true});
  expect(await rows('SELECT * FROM events ORDER BY id')).toEqual(after);
  await expect(repairClock(connection,'main',q,{...input,id:'twice'})).rejects.toThrow('overlaps');
  await expect(repairClock(connection,'main',q,{...input,offsetMs:636000})).rejects.toThrow('different evidence');
});

test('changed preview refuses all writes', async () => {
  await setup();
  const preview=await repairClock(connection,'main',q,input);
  await connection.run('UPDATE events SET received_at=received_at+1 WHERE id=?',['one']);
  await expect(repairClock(connection,'main',q,{...input,apply:true,expectedDigest:preview.digest})).rejects.toThrow('preview changed');
  expect(await rows('SELECT * FROM clock_repair_rows')).toHaveLength(0);
});

test('ambiguous hour, local midnight and active windows require better evidence', async () => {
  await setup();
  await connection.run('UPDATE events SET received_at=? WHERE id=?',[day+7200000-input.offsetMs,'one']);
  expect(await repairClock(connection,'main',q,input)).toMatchObject({blocked:true,ambiguousCount:1});
  await expect(repairClock(connection,'main',q,{...input,apply:true})).rejects.toThrow('ambiguous');
  // Engagement is excluded from hourly visitor/event metrics; it still receives
  // the same timestamp correction and never permits a local-date change.
  await connection.run("UPDATE events SET name='engagement' WHERE id='one'");
  expect(await repairClock(connection,'main',q,input)).toMatchObject({applied:false,events:2});
  await connection.run('UPDATE events SET received_at=? WHERE id=?',[time,'one']);
  await expect(repairClock(connection,'main',{...q,timezone:'Etc/GMT+2'},{...input,apply:true})).rejects.toThrow('visitor date');
  await expect(repairClock(connection,'main',{...q,start:Date.now()-1000,end:Date.now()},input)).rejects.toThrow('still-active');
});

test('a session crossing an unsafe boundary rolls back events, bots and audit rows', async () => {
  await setup();
  await connection.run('UPDATE sessions SET started_at=?,last_at=?,last_behavior_at=?',[q.end-1000,q.end+1000,q.end+1000]);
  const before=await rows('SELECT * FROM events ORDER BY id');
  const preview=await repairClock(connection,'main',q,input);
  await expect(repairClock(connection,'main',q,{...input,apply:true,expectedDigest:preview.digest})).rejects.toThrow('chronology');
  expect(await rows('SELECT * FROM events ORDER BY id')).toEqual(before);
  expect(await rows('SELECT * FROM clock_repairs')).toHaveLength(0);
  expect(await rows('SELECT * FROM clock_repair_rows')).toHaveLength(0);
});

test('invalid correction ranges and empty sites are rejected', async () => {
  await setup();
  for (const patch of [{offsetMs:-1},{offsetMs:900001},{uncertaintyMs:-1},{uncertaintyMs:10001},{evidence:''}])
    await expect(repairClock(connection,'main',q,{...input,...patch})).rejects.toThrow('Invalid');
  await expect(repairClock(connection,'main',{...q,siteId:'empty'},input)).rejects.toThrow('native events');
});

test('shifting an interior event past its straddling session bounds rejects with 409 and rolls back', async () => {
  await setup();
  // Session starts before q.start and ends after q.end, so neither started_at nor last_at shifts,
  // while interior events ('one' at q.end-600s, 'two' at q.end-599s) shift by +635s PAST session.last_at (q.end+10s)!
  await connection.run(
    'UPDATE sessions SET started_at=?,last_at=?,last_behavior_at=? WHERE id=?',
    [q.start - 60_000, q.end + 10_000, q.end + 10_000, 's'],
  );
  const before = await rows('SELECT * FROM events ORDER BY id');
  const preview = await repairClock(connection, 'main', q, input);
  await expect(
    repairClock(connection, 'main', q, { ...input, apply: true, expectedDigest: preview.digest }),
  ).rejects.toThrow('outside session bounds');
  expect(await rows('SELECT * FROM events ORDER BY id')).toEqual(before);
  expect(await rows('SELECT * FROM clock_repairs')).toHaveLength(0);
  expect(await rows('SELECT * FROM clock_repair_rows')).toHaveLength(0);
});
