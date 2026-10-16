import type { ControlDatabase } from './index';
import { HttpError } from '@evumi/shared';
export function isInstanceAdmin(db:ControlDatabase,userId:string) {
  return !!db.sqlite.query('SELECT 1 FROM instance_admins WHERE user_id=?').get(userId);
}
export function instanceReport(db:ControlDatabase,userId:string,input:Record<string,unknown>) {
  if(!isInstanceAdmin(db,userId))throw new HttpError(403,'需要平台管理员权限');
  const kind=input.kind ?? 'users';
  if(!['users','teams','sites'].includes(String(kind)))throw new HttpError(400,'无效的列表');
  const offset=Number(input.offset??0),limit=Number(input.limit??25),search=String(input.search??'').trim();
  if(!Number.isInteger(offset)||offset<0||offset>1000000||!Number.isInteger(limit)||limit<1||limit>100||search.length>200)throw new HttpError(400,'无效的分页或搜索参数');
  const pattern=`%${search.replace(/[\\%_]/g,'\\$&')}%`;
  const definitions={
    users:{from:'user u',filter:"(u.name LIKE ? ESCAPE '\\' OR u.email LIKE ? ESCAPE '\\')",fields:`u.id,u.name,u.email,u.email_verified verified,u.created_at createdAt,(SELECT count(*) FROM memberships m WHERE m.user_id=u.id) members,(SELECT count(*) FROM sites s JOIN memberships m ON m.team_id=s.team_id WHERE m.user_id=u.id AND m.role!='guest') sites,EXISTS(SELECT 1 FROM instance_admins a WHERE a.user_id=u.id) isAdmin`,sort:'u.created_at DESC,u.id'},
    teams:{from:'teams t',filter:"(t.name LIKE ? ESCAPE '\\' OR t.id LIKE ? ESCAPE '\\')",fields:'t.id,t.name,t.created_at createdAt,(SELECT count(*) FROM memberships m WHERE m.team_id=t.id) members,(SELECT count(*) FROM sites s WHERE s.team_id=t.id) sites',sort:'t.created_at DESC,t.id'},
    sites:{from:'sites s JOIN teams t ON t.id=s.team_id',filter:"(s.domain LIKE ? ESCAPE '\\' OR t.name LIKE ? ESCAPE '\\')",fields:'s.id,s.domain,s.name,t.name team,s.timezone,s.is_public isPublic,s.created_at createdAt',sort:'s.created_at DESC,s.id'},
  };
  const def=definitions[kind as keyof typeof definitions];
  const summary=db.sqlite.query('SELECT (SELECT count(*) FROM user) users,(SELECT count(*) FROM teams) teams,(SELECT count(*) FROM sites) sites,(SELECT count(*) FROM sites WHERE is_public=1) publicSites').get();
  const total=(db.sqlite.query(`SELECT count(*) total FROM ${def.from} WHERE ${def.filter}`).get(pattern,pattern) as {total:number}).total;
  const rows=db.sqlite.query(`SELECT ${def.fields} FROM ${def.from} WHERE ${def.filter} ORDER BY ${def.sort} LIMIT ? OFFSET ?`).all(pattern,pattern,limit,offset);
  return {summary,rows,total,offset,limit,hasMore:offset+rows.length<total};
}
