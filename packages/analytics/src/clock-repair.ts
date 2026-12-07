import { createHash } from 'node:crypto';
import type { DuckDBConnection } from '@duckdb/node-api';
import { HttpError, type ReportRequest } from '@evumi/shared';

/** Internal, bounded operator repair. Original timestamps remain in an audit table. */
export async function repairClock(connection: DuckDBConnection, db: string, q: ReportRequest, input: unknown) {
  const v = input as { id: string; offsetMs: number; uncertaintyMs: number; evidence: string; apply?: boolean; expectedDigest?: string };
  if (!v || typeof v.id !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(v.id)
    || !Number.isSafeInteger(v.offsetMs) || v.offsetMs <= 0 || v.offsetMs > 900000
    || !Number.isSafeInteger(v.uncertaintyMs) || v.uncertaintyMs < 0 || v.uncertaintyMs > 10000
    || typeof v.evidence !== 'string' || !v.evidence.trim() || v.evidence.length > 2000
    || !Number.isSafeInteger(q.start) || !Number.isSafeInteger(q.end) || q.start >= q.end
    || q.end - q.start > 86400000 || q.end + v.offsetMs + v.uncertaintyMs > Date.now() - 60000
    || (v.apply !== undefined && typeof v.apply !== 'boolean'))
    throw new HttpError(422, 'Invalid or still-active clock repair window');
  const rows = async (sql: string, values: any[] = []) => (await connection.runAndReadAll(sql, values)).getRowObjectsJson() as any[];
  await connection.run(`CREATE TABLE IF NOT EXISTS ${db}.clock_repairs(id VARCHAR PRIMARY KEY,site_id VARCHAR,window_start BIGINT,window_end BIGINT,offset_ms BIGINT,digest VARCHAR,receipt JSON,created_at BIGINT);
    CREATE TABLE IF NOT EXISTS ${db}.clock_repair_rows(repair_id VARCHAR,kind VARCHAR,row_id VARCHAR,before_value JSON,after_value JSON,PRIMARY KEY(repair_id,kind,row_id));`);
  const existing = (await rows(`SELECT * FROM ${db}.clock_repairs WHERE id=?`, [v.id]))[0];
  if (existing) {
    const receipt = JSON.parse(existing.receipt);
    if (existing.site_id !== q.siteId || Number(existing.window_start) !== q.start || Number(existing.window_end) !== q.end || Number(existing.offset_ms) !== v.offsetMs
      || receipt.uncertaintyMs !== v.uncertaintyMs || receipt.evidence !== v.evidence)
      throw new HttpError(409, 'Repair ID already used for different evidence');
    return { ...receipt, alreadyApplied: true };
  }
  const overlap = await rows(`SELECT id FROM ${db}.clock_repairs WHERE site_id=? AND window_start<? AND window_end+offset_ms>?`, [q.siteId,q.end,q.start]);
  if (overlap.length) throw new HttpError(409, 'Clock repair overlaps an earlier correction');
  const events = await rows(`SELECT id,session_id,received_at,name FROM ${db}.events WHERE site_id=? AND source_id='native' AND received_at>=? AND received_at<? ORDER BY id LIMIT 100001`, [q.siteId,q.start,q.end]);
  if (!events.length || events.length > 100000) throw new HttpError(422, 'Clock repair requires 1–100000 native events');
  // Session fields can straddle the repair boundary; apply the same transform to
  // each stored instant. Keep visitor IDs, attribution, ordering and durations intact
  // for sessions wholly within the affected period.
  const sessions = await rows(`SELECT id,started_at,last_at,last_behavior_at FROM ${db}.sessions WHERE site_id=? AND id IN
    (SELECT DISTINCT session_id FROM ${db}.events WHERE site_id=? AND source_id='native' AND received_at>=? AND received_at<?) ORDER BY id`, [q.siteId,q.siteId,q.start,q.end]);
  const bots = await rows(`SELECT id,received_at FROM ${db}.bot_events WHERE site_id=? AND received_at>=? AND received_at<? ORDER BY id LIMIT 100001`, [q.siteId,q.start,q.end]);
  if (bots.length > 100000) throw new HttpError(422, 'Clock repair bot limit exceeded');
  // A bounded estimate is only safe for hourly totals when both ends of its
  // uncertainty interval fall in the same local hour. Never move a visitor to a
  // different local date: its daily anonymous identity cannot be regenerated.
  const uncertain = await rows(`SELECT id,name,received_at FROM ${db}.events WHERE site_id=$1 AND source_id='native' AND received_at>=$2 AND received_at<$3 AND (
    (name!='engagement' AND strftime(timezone($6::VARCHAR,to_timestamp((received_at+$4-$5)/1000.0)), '%Y-%m-%d %H') != strftime(timezone($6::VARCHAR,to_timestamp((received_at+$4+$5)/1000.0)), '%Y-%m-%d %H')) OR
    strftime(timezone($6::VARCHAR,to_timestamp(received_at/1000.0)), '%Y-%m-%d') != strftime(timezone($6::VARCHAR,to_timestamp((received_at+$4)/1000.0)), '%Y-%m-%d'))`,
    [q.siteId,q.start,q.end,v.offsetMs,v.uncertaintyMs,q.timezone]);
  if (uncertain.length) {
    if (!v.apply) return {id:v.id,siteId:q.siteId,applied:false,blocked:true,ambiguousCount:uncertain.length,ambiguousEvents:uncertain.slice(0,100)};
    throw new HttpError(409, 'Clock estimate has ambiguous hourly buckets or changes a visitor date');
  }
  const digest = createHash('sha256').update(JSON.stringify([q.siteId,q.start,q.end,v.offsetMs,v.uncertaintyMs,v.evidence,events,sessions,bots])).digest('hex');
  const buckets = await rows(`SELECT floor(received_at/3600000)*3600000 AS old_hour,floor((received_at+?)/3600000)*3600000 AS new_hour,count(*) AS events
    FROM ${db}.events WHERE site_id=? AND source_id='native' AND received_at>=? AND received_at<? AND name!='engagement' GROUP BY 1,2 ORDER BY 1,2`, [v.offsetMs,q.siteId,q.start,q.end]);
  const receipt = { id:v.id,siteId:q.siteId,start:q.start,end:q.end,offsetMs:v.offsetMs,uncertaintyMs:v.uncertaintyMs,evidence:v.evidence,digest,events:events.length,sessions:sessions.length,bots:bots.length,buckets };
  if (!v.apply) return { ...receipt, applied:false };
  if (v.expectedDigest !== digest) throw new HttpError(409, 'Clock repair preview changed; inspect a fresh preview');
  const shifted = (value: unknown) => Number(value) >= q.start && Number(value) < q.end ? Number(value) + v.offsetMs : Number(value);
  await connection.run('BEGIN');
  try {
    for (const e of events) await connection.run(`INSERT INTO ${db}.clock_repair_rows VALUES (?,?,?,?,?)`, [v.id,'event',e.id,JSON.stringify({received_at:Number(e.received_at)}),JSON.stringify({received_at:Number(e.received_at)+v.offsetMs})]);
    for (const b of bots) await connection.run(`INSERT INTO ${db}.clock_repair_rows VALUES (?,?,?,?,?)`, [v.id,'bot',b.id,JSON.stringify({received_at:Number(b.received_at)}),JSON.stringify({received_at:Number(b.received_at)+v.offsetMs})]);
    const sessionAfter = new Map<string, { started_at: number; last_at: number; last_behavior_at: number }>();
    for (const s of sessions) {
      const before = {started_at:Number(s.started_at),last_at:Number(s.last_at),last_behavior_at:Number(s.last_behavior_at)};
      const after = {started_at:shifted(s.started_at),last_at:shifted(s.last_at),last_behavior_at:shifted(s.last_behavior_at)};
      if (after.started_at > after.last_behavior_at || after.last_behavior_at > after.last_at)
        throw new HttpError(409, 'Clock repair would invert session chronology');
      sessionAfter.set(String(s.id), after);
      await connection.run(`INSERT INTO ${db}.clock_repair_rows VALUES (?,?,?,?,?)`, [v.id,'session',s.id,JSON.stringify(before),JSON.stringify(after)]);
      await connection.run(`UPDATE ${db}.sessions SET started_at=?,last_at=?,last_behavior_at=? WHERE site_id=? AND id=?`, [after.started_at,after.last_at,after.last_behavior_at,q.siteId,s.id]);
    }
    for (const e of events) {
      const after = sessionAfter.get(String(e.session_id));
      if (!after) continue;
      const newTime = Number(e.received_at) + v.offsetMs;
      if (newTime < after.started_at || newTime > after.last_at || (e.name !== 'engagement' && newTime > after.last_behavior_at))
        throw new HttpError(409, 'Clock repair would invert session chronology by moving an event outside session bounds');
    }
    await connection.run(`UPDATE ${db}.events SET received_at=received_at+? WHERE site_id=? AND source_id='native' AND received_at>=? AND received_at<?`, [v.offsetMs,q.siteId,q.start,q.end]);
    await connection.run(`UPDATE ${db}.bot_events SET received_at=received_at+? WHERE site_id=? AND received_at>=? AND received_at<?`, [v.offsetMs,q.siteId,q.start,q.end]);
    await connection.run(`INSERT INTO ${db}.clock_repairs VALUES (?,?,?,?,?,?,?,?)`, [v.id,q.siteId,q.start,q.end,v.offsetMs,digest,JSON.stringify({...receipt,applied:true}),Date.now()]);
    await connection.run('COMMIT');
    return { ...receipt, applied:true };
  } catch (error) { await connection.run('ROLLBACK').catch(() => {}); throw error; }
}
