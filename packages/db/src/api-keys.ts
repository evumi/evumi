import { createHash, randomBytes } from 'node:crypto';
import type { ControlDatabase } from './index';
import { HttpError, object, string, type Site } from '@evumi/shared';

type Key = {id:string;userId:string;teamId:string|null;kind:'stats'|'sites'|'crawls';name:string;prefix:string;siteIds:string[]|null;createdAt:number;lastUsedAt:number|null;expiresAt:number|null;revokedAt:number|null};
const columns='id,user_id userId,team_id teamId,kind,crawl_ingest crawlIngest,name,prefix,site_ids siteIds,created_at createdAt,last_used_at lastUsedAt,expires_at expiresAt,revoked_at revokedAt';
// A crawler key is a 'stats' row with the crawl_ingest flag: the kind CHECK constraint stays, and the flag is write-only.
const decode=(r:any):Key=>{const{crawlIngest,...key}=r;return{...key,kind:crawlIngest?'crawls':key.kind,siteIds:r.siteIds===null?null:JSON.parse(r.siteIds)};};
const hash=(v:string)=>createHash('sha256').update(v).digest('hex');
function issuer(db:ControlDatabase,userId:string,teamId:string){
  if(!['owner','admin','editor'].includes(db.teamRole(userId,teamId)))throw new HttpError(403,'Team editor access required to create an API key');
}
/** Adds the crawler flag; an old fixture without api_keys has nothing to flag. Idempotent. */
export function crawlIngestKeyMigration(sqlite:ControlDatabase['sqlite']){
  if(!sqlite.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='api_keys'").get())return;
  if(sqlite.query("SELECT 1 FROM pragma_table_info('api_keys') WHERE name='crawl_ingest'").get())return;
  sqlite.exec('ALTER TABLE api_keys ADD COLUMN crawl_ingest INTEGER NOT NULL DEFAULT 0 CHECK(crawl_ingest IN (0,1))');
}
export function listApiKeys(db:ControlDatabase,userId:string,teamId:string):Key[]{
  const role=db.teamRole(userId,teamId),admin=['owner','admin'].includes(role);
  return db.sqlite.query(`SELECT ${columns} FROM api_keys WHERE team_id=? ${admin?'':'AND user_id=?'} ORDER BY created_at DESC`).all(...(admin?[teamId]:[teamId,userId])).map(decode);
}
export function createApiKey(db:ControlDatabase,userId:string,teamId:string,input:unknown,now=Date.now()){
  const v=object(input),name=string(v.name,'key name',100);
  const kind=v.kind??'stats';
  if(kind!=='stats'&&kind!=='sites'&&kind!=='crawls')throw new HttpError(400,'Invalid API key type');
  let siteIds:string[]|null=null;
  if(v.siteIds!==undefined&&v.siteIds!==null){
    if(!Array.isArray(v.siteIds)||!v.siteIds.length||v.siteIds.length>200||v.siteIds.some(s=>typeof s!=='string'))throw new HttpError(400,'Choose 1–200 sites or the whole team');
    siteIds=[...new Set(v.siteIds as string[])].sort();
  }
  const expiresAt=v.expiresAt===undefined||v.expiresAt===null?null:Number(v.expiresAt);
  if(expiresAt!==null&&(!Number.isSafeInteger(expiresAt)||expiresAt<=now||expiresAt>now+3660*86400000))throw new HttpError(400,'Invalid API key expiry');
  return db.sqlite.transaction(()=>{
    issuer(db,userId,teamId);
    if(kind==='sites')db.requireTeamAdmin(userId,teamId);
    for(const id of siteIds||[])if(!db.sqlite.query('SELECT 1 FROM sites WHERE id=? AND team_id=?').get(id,teamId))throw new HttpError(404,'Site not found');
    const n=db.sqlite.query<{n:number},[string,number]>('SELECT count(*) n FROM api_keys WHERE team_id=? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>?)').get(teamId,now)!.n;
    if(n>=50)throw new HttpError(409,'A team can have at most 50 active API keys');
    const prefixTag=kind==='crawls'?'evumi_crawl_':'evumi_';
    const token=prefixTag+randomBytes(32).toString('base64url'),id=crypto.randomUUID(),prefix=token.slice(0,kind==='crawls'?19:13);
    db.sqlite.query('INSERT INTO api_keys(id,user_id,token_hash,name,created_at,team_id,site_ids,prefix,expires_at,kind,crawl_ingest) VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(id,userId,hash(token),name,now,teamId,siteIds?JSON.stringify(siteIds):null,prefix,expiresAt,kind==='crawls'?'stats':kind,kind==='crawls'?1:0);
    return {id,name,teamId,siteIds,prefix,createdAt:now,expiresAt,kind,token};
  })();
}
export function revokeApiKey(db:ControlDatabase,userId:string,teamId:string,id:string,now=Date.now()){
  const role=db.teamRole(userId,teamId),key=db.sqlite.query<{user_id:string},[string,string]>('SELECT user_id FROM api_keys WHERE id=? AND team_id=?').get(id,teamId);
  if(!key||key.user_id!==userId&&!['owner','admin'].includes(role))throw new HttpError(404,'API key not found');
  db.sqlite.query('UPDATE api_keys SET revoked_at=coalesce(revoked_at,?) WHERE id=?').run(now,id);
  return {revoked:true};
}
export type ApiAccess={keyId:string;userId:string;kind:'stats'|'sites'|'crawls';teamId:string;siteIds:string[]|null;remaining:number;resetAt:number};
/** Authentication and quota are checked atomically and survive app restarts. No session fallback. */
/** A crawler key writes crawl records and nothing else: every other endpoint rejects it, and the crawl endpoint accepts no other kind. */
export function authenticateApiKey(db:ControlDatabase,authorization:string|null,now=Date.now(),purpose?:'crawls'):ApiAccess {
  const token=/^Bearer ((?:evumi_crawl_|(?:evumi|mizu)_)[A-Za-z0-9_-]{43})$/i.exec(authorization||'')?.[1];
  if(!token)throw new HttpError(401,'Invalid API key');
  return db.sqlite.transaction(()=>{
    const row=db.sqlite.query(`SELECT ${columns} FROM api_keys WHERE token_hash=?`).get(hash(token));
    if(!row)throw new HttpError(401,'Invalid API key');
    const key=decode(row);
    if(!key.teamId||key.revokedAt!==null||key.expiresAt!==null&&key.expiresAt<=now)throw new HttpError(401,'Invalid API key');
    // A key is a machine credential: its issuer must still hold the role, but a team's two-factor
    // requirement, which governs how people sign in, does not suspend it.
    const teamId=key.teamId;
    try{db.asMachine(()=>{issuer(db,key.userId,teamId);if(key.kind==='sites')db.requireTeamAdmin(key.userId,teamId);});}catch{throw new HttpError(401,'Invalid API key');}
    if(key.kind==='crawls'&&purpose!=='crawls')throw new HttpError(401,'Invalid API key');
    if(purpose==='crawls'&&key.kind!=='crawls')throw new HttpError(403,'A crawler ingest key is required');
    db.sqlite.query('INSERT INTO api_key_limits(key_id,started_at,requests) VALUES (?,?,0) ON CONFLICT(key_id) DO UPDATE SET started_at=excluded.started_at,requests=0 WHERE api_key_limits.started_at+3600000<=excluded.started_at').run(key.id,now);
    const usage=db.sqlite.query<{started_at:number;requests:number},[string]>('SELECT started_at,requests FROM api_key_limits WHERE key_id=?').get(key.id)!;
    if(usage.requests>=600)throw new ApiRateLimitError(Math.max(1,Math.ceil((usage.started_at+3600000-now)/1000)));
    db.sqlite.query('UPDATE api_key_limits SET requests=requests+1 WHERE key_id=?').run(key.id);
    if (key.lastUsedAt === null || now - key.lastUsedAt >= 60_000) {
      db.sqlite.query('UPDATE api_keys SET last_used_at=? WHERE id=?').run(now, key.id);
    }
    return {keyId:key.id,userId:key.userId,kind:key.kind,teamId,siteIds:key.siteIds,remaining:599-usage.requests,resetAt:usage.started_at+3600000};
  })();
}
export class ApiRateLimitError extends HttpError {constructor(public retryAfter:number){super(429,'API rate limit exceeded');}}
export function apiKeySite(db:ControlDatabase,access:ApiAccess,domain:unknown):Site {
  if(typeof domain!=='string'||domain.length>253)throw new HttpError(400,'site_id is required');
  const site=db.resolveDomain(domain);
  if(!site||site.teamId!==access.teamId||access.siteIds&&!access.siteIds.includes(site.id))throw new HttpError(404,'Site not found');
  return site;
}
