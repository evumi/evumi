import { createHash } from 'node:crypto';
import type { DuckDBConnection } from '@duckdb/node-api';
import { HttpError, type ReportRequest } from '@evumi/shared';

type Anchor = { id: string; time: number; name: string; pathname: string };
type Repair = { sessionId: string; country: string; mobileApp?: boolean; anchors: Anchor[] };
/** Operator-only correction of missing attribution, never visitor counts or event identity. */
export async function repairDimensions(connection: DuckDBConnection, db: string, q: ReportRequest, input: unknown) {
  const v = input as { id: string; apply?: boolean; sessions: Repair[] };
  const bad = () => { throw new HttpError(422, 'Invalid dimension repair'); };
  if (!v || typeof v.id !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(v.id)
    || (v.apply !== undefined && typeof v.apply !== 'boolean') || !Array.isArray(v.sessions)
    || !v.sessions.length || v.sessions.length > 500 || q.end - q.start > 86400000 || q.end > Date.now()) bad();
  const seen = new Set<string>(); let anchorCount = 0;
  for (const r of v.sessions) {
    if (!r || typeof r.sessionId !== 'string' || r.sessionId.length > 200 || seen.has(r.sessionId)
      || !/^[A-Z]{2}$/.test(r.country) || ['ZZ','XX','T1'].includes(r.country)
      || (r.mobileApp !== undefined && typeof r.mobileApp !== 'boolean') || !Array.isArray(r.anchors) || !r.anchors.length) bad();
    seen.add(r.sessionId);
    for (const a of r.anchors) {
      if (++anchorCount > 5000 || !a || typeof a.id !== 'string' || a.id.length > 200 || !Number.isSafeInteger(a.time)
        || a.time < q.start || a.time >= q.end || typeof a.name !== 'string' || a.name.length > 200
        || typeof a.pathname !== 'string' || a.pathname.length > 2000) bad();
    }
  }
  const digest = createHash('sha256').update(JSON.stringify([q.siteId,q.start,q.end,v.sessions])).digest('hex');
  const rows = async (sql: string, values: any[] = []) => (await connection.runAndReadAll(sql, values)).getRowObjectsJson() as any[];
  await connection.run(`CREATE TABLE IF NOT EXISTS ${db}.dimension_repairs(id VARCHAR PRIMARY KEY,site_id VARCHAR,digest VARCHAR,receipt JSON,created_at BIGINT)`);
  await connection.run(`CREATE TABLE IF NOT EXISTS ${db}.dimension_repair_rows(repair_id VARCHAR,kind VARCHAR,row_id VARCHAR,before_value JSON,PRIMARY KEY(repair_id,kind,row_id))`);
  const existing = (await rows(`SELECT * FROM ${db}.dimension_repairs WHERE id=?`, [v.id]))[0];
  if (existing) {
    if (existing.site_id !== q.siteId || existing.digest !== digest) throw new HttpError(409, 'Repair ID already used for different evidence');
    return { ...JSON.parse(existing.receipt), alreadyApplied: true };
  }
  const planned: { r: Repair; events: any[]; session: any }[] = [];
  for (const r of v.sessions) {
    const session = (await rows(`SELECT id,attribution FROM ${db}.sessions WHERE site_id=? AND id=?`, [q.siteId,r.sessionId]))[0];
    if (!session) throw new HttpError(409, 'Repair session not found in site');
    const events = await rows(`SELECT id,received_at,name,pathname,country,browser FROM ${db}.events WHERE site_id=? AND session_id=?`, [q.siteId,r.sessionId]);
    for (const a of r.anchors) if (!events.some(e => e.id === a.id && Number(e.received_at) === a.time && e.name === a.name && e.pathname === a.pathname))
      throw new HttpError(409, 'Repair anchor no longer matches stored event');
    const attribution = typeof session.attribution === 'string' ? JSON.parse(session.attribution) : session.attribution;
    if (!attribution || (attribution.country && attribution.country !== r.country)
      || events.some(e => e.country && e.country !== r.country)
      || (r.mobileApp && (events.some(e => e.browser && e.browser !== 'Mobile App') || (attribution.browser && attribution.browser !== 'Mobile App'))))
      throw new HttpError(409, 'Repair would overwrite known attribution');
    planned.push({ r,events,session:{ ...session,attribution } });
  }
  const receipt = { id:v.id,siteId:q.siteId,digest,sessions:planned.length,
    countryEvents:planned.reduce((n,p)=>n+p.events.filter(e=>!e.country).length,0),
    browserEvents:planned.reduce((n,p)=>n+(p.r.mobileApp?p.events.filter(e=>!e.browser).length:0),0) };
  if (!v.apply) return { ...receipt, applied:false };
  await connection.run('BEGIN');
  try {
    for (const { r,events,session } of planned) {
      await connection.run(`INSERT INTO ${db}.dimension_repair_rows VALUES (?,?,?,?)`,[v.id,'session',r.sessionId,JSON.stringify(session.attribution)]);
      for (const e of events) if (!e.country || (r.mobileApp && !e.browser))
        await connection.run(`INSERT INTO ${db}.dimension_repair_rows VALUES (?,?,?,?)`,[v.id,'event',e.id,JSON.stringify({country:e.country,browser:e.browser})]);
      await connection.run(`UPDATE ${db}.events SET country=CASE WHEN country='' THEN ? ELSE country END,browser=CASE WHEN ? AND browser='' THEN 'Mobile App' ELSE browser END WHERE site_id=? AND session_id=?`,[r.country,!!r.mobileApp,q.siteId,r.sessionId]);
      const attribution={...session.attribution,country:r.country,...(r.mobileApp?{browser:'Mobile App'}:{})};
      await connection.run(`UPDATE ${db}.sessions SET attribution=? WHERE site_id=? AND id=?`,[JSON.stringify(attribution),q.siteId,r.sessionId]);
    }
    await connection.run(`INSERT INTO ${db}.dimension_repairs VALUES (?,?,?,?,?)`,[v.id,q.siteId,digest,JSON.stringify({...receipt,applied:true}),Date.now()]);
    await connection.run('COMMIT');
    return {...receipt,applied:true};
  } catch (error) { await connection.run('ROLLBACK').catch(() => {}); throw error; }
}
