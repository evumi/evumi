import {expect,test} from 'bun:test';
import {ControlDatabase,instanceReport,isInstanceAdmin} from './index';
test('platform administration is explicit and metadata only, with bounded literal search',()=>{
 const db=new ControlDatabase(':memory:');try{
  for(const id of ['operator','owner','viewer'])db.sqlite.query('INSERT INTO user(id,name,email,created_at,updated_at) VALUES (?,?,?,?,?)').run(id,id,id+'@example.test',1,1);
  const team=db.createTeam('owner','Example'),site=db.createSite('owner',team.id,'private.test','UTC');
  for(const id of ['owner','viewer'])expect(()=>instanceReport(db,id,{})).toThrow('需要平台管理员权限');
  db.sqlite.query('INSERT INTO instance_admins VALUES (?,?)').run('operator',1);
  expect(isInstanceAdmin(db,'operator')).toBe(true);
  const report=instanceReport(db,'operator',{kind:'users',limit:2});
  expect(report.total).toBe(3);expect(report.rows.length).toBe(2);expect(report.hasMore).toBe(true);
  expect(instanceReport(db,'operator',{search:'%'}).total).toBe(0);
  expect(instanceReport(db,'operator',{search:"' OR 1=1 --"}).total).toBe(0);
  expect(()=>instanceReport(db,'operator',{limit:1000})).toThrow();
  expect(()=>instanceReport(db,'operator',{kind:'account'})).toThrow();
  expect(instanceReport(db,'operator',{kind:'sites'}).rows[0]).toMatchObject({domain:'private.test',isPublic:0,team:'Example'});
  expect(()=>db.reportSite('operator',site.id)).toThrow();
  const fields=Object.keys(report.rows[0] as object);
  for(const forbidden of ['password','token','credentials','ip_address','user_agent'])expect(fields).not.toContain(forbidden);
 }finally{db.close();}
});
