import { test, expect } from 'bun:test';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ControlDatabase,saveGoal,siteGoals } from './index';
import { validGoal, goalPathRegex, matchesGoalPath, validFunnel, goalToFunnelStep } from '@evumi/shared';

test('existing goal database upgrades without losing IDs; property rules coexist and survive reopening',()=>{
 const dir=mkdtempSync(join(tmpdir(),'evumi-goal-upgrade-')),path=join(dir,'control.sqlite');let db=new ControlDatabase(path);
 try {
  db.sqlite.query('INSERT INTO user(id,name,email,email_verified,image,created_at,updated_at) VALUES (?,?,?,0,NULL,0,0)').run('owner','Owner','goal@example.test');
  const team=db.createTeam('owner','Goals'),site=db.createSite('owner',team.id,'goals.test','UTC');
  // Reconstruct the actual pre-v8 schema, not merely a fresh database.
  db.sqlite.exec("DROP TABLE goals; CREATE TABLE goals (id TEXT PRIMARY KEY,site_id TEXT NOT NULL REFERENCES sites(id),name TEXT NOT NULL,kind TEXT NOT NULL CHECK(kind IN ('event','page')),value TEXT NOT NULL,created_at INTEGER NOT NULL,UNIQUE(site_id,kind,value)); DELETE FROM schema_migrations WHERE version=8;");
  db.sqlite.query('INSERT INTO goals VALUES (?,?,?,?,?,?)').run('legacy',site.id,'Purchase','event','Purchase',123);
  db.close();db=new ControlDatabase(path);
  expect(siteGoals(db,site.id)).toEqual([{id:'legacy',name:'Purchase',kind:'event',value:'Purchase'}]);
  const pro=saveGoal(db,'owner',site.id,{name:'Pro',kind:'event',value:'Purchase',customProps:{z:'1',plan:'pro'}});
  expect(()=>saveGoal(db,'owner',site.id,{...pro,customProps:{plan:'pro',z:'1'}})).toThrow('已存在');
  const free=saveGoal(db,'owner',site.id,{name:'Free',kind:'event',value:'Purchase',customProps:{plan:'free'}});
  const scroll=saveGoal(db,'owner',site.id,{name:'Scroll',kind:'page',value:'/docs/*',scrollThreshold:0});
  expect(()=>saveGoal(db,'owner',site.id,{...scroll,scrollThreshold:101})).toThrow('0–100');
  db.close();db=new ControlDatabase(path);
  expect(siteGoals(db,site.id)).toContainEqual(pro);expect(siteGoals(db,site.id)).toContainEqual(free);expect(siteGoals(db,site.id)).toContainEqual(scroll);
  expect(validFunnel({mode:'sequential',counting:'sessions',windowMinutes:0,steps:[goalToFunnelStep(pro),goalToFunnelStep(scroll)]}).steps[1]).toMatchObject({match:'glob',scrollThreshold:0});
  expect(()=>validGoal({...pro,customProps:{a:'',b:'1'}})).toThrow();
  expect(()=>validGoal({...pro,scrollThreshold:50})).toThrow();
  expect(()=>validGoal({...pro,kind:'page',value:'/'})).toThrow();
 } finally {db.close();rmSync(dir,{recursive:true,force:true});}
});
test('CE wildcard syntax is escaped, crosses directories and matches the bounded funnel implementation',()=>{
 const patterns=['/docs/*','/docs/**','/a.b/*','/a+b[0]/*','/one*|/two*','/literal|pipe','/'+('*a'.repeat(40))+'b'];
 const paths=['/docs/','/docs/a/b','/docs/*/a','/docs-other','/a.b/one','/axb/one','/a+b[0]/one','/one-end','prefix/two-end','/literal|pipe','/'+('a'.repeat(80))];
 for(const pattern of patterns) for(const path of paths) {
  // Avoid executing a catastrophic backtracking regexp in the assertion fixture itself.
  if(pattern.length>80) {expect(matchesGoalPath(path,pattern)).toBe(false);continue;}
  expect(matchesGoalPath(path,pattern)).toBe(pattern.includes('*')?new RegExp(goalPathRegex(pattern)).test(path):path===pattern);
 }
});
