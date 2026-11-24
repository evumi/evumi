import {test,expect} from 'bun:test';
import {createHash} from 'node:crypto';
import {ControlDatabase,createApiKey,listApiKeys,revokeApiKey,authenticateApiKey,apiKeySite} from './index';
function fixture(){const db=new ControlDatabase(':memory:');for(const id of ['owner','editor','viewer','guest'])db.sqlite.query('INSERT INTO user(id,name,email,email_verified,image,created_at,updated_at) VALUES (?,?,?,0,NULL,0,0)').run(id,id,id+'@test.invalid');const team=db.createTeam('owner','API team'),other=db.createTeam('owner','Other team');for(const role of ['editor','viewer','guest'])db.sqlite.query('INSERT INTO memberships(team_id,user_id,role) VALUES (?,?,?)').run(team.id,role,role);const site=db.createSite('owner',team.id,'api.test','UTC'),second=db.createSite('owner',team.id,'second.test','UTC'),outside=db.createSite('owner',other.id,'outside.test','UTC');return {db,team,site,second,outside};}
test('API keys are scoped, one-time secrets; membership changes immediately revoke access',()=>{
 const {db,team,site,second,outside}=fixture();try{
 const key=createApiKey(db,'owner',team.id,{name:'deployment',siteIds:[site.id]},1000);
 expect(listApiKeys(db,'owner',team.id)[0]).not.toHaveProperty('token');expect(listApiKeys(db,'owner',team.id)[0]).not.toHaveProperty('token_hash');
 expect(JSON.stringify(db.sqlite.query('SELECT * FROM api_keys').all())).not.toContain(key.token);
 const auth=authenticateApiKey(db,'Bearer '+key.token,1001);expect(auth.remaining).toBe(599);expect(apiKeySite(db,auth,'api.test').id).toBe(site.id);
 expect(()=>apiKeySite(db,auth,second.domain)).toThrow('Site not found');expect(()=>apiKeySite(db,auth,outside.domain)).toThrow('Site not found');
 expect(()=>createApiKey(db,'viewer',team.id,{name:'bad'})).toThrow();expect(()=>createApiKey(db,'guest',team.id,{name:'bad'})).toThrow();
 expect(()=>createApiKey(db,'owner',team.id,{name:'bad',siteIds:[outside.id]})).toThrow();
 const editor=createApiKey(db,'editor',team.id,{name:'editor'},1000);expect(listApiKeys(db,'editor',team.id)).toHaveLength(1);
 expect(()=>revokeApiKey(db,'editor',team.id,key.id)).toThrow();db.updateRole('owner',team.id,'editor','viewer');expect(()=>authenticateApiKey(db,'Bearer '+editor.token,1002)).toThrow('Invalid API key');
 revokeApiKey(db,'owner',team.id,key.id,1003);expect(()=>authenticateApiKey(db,'Bearer '+key.token,1004)).toThrow('Invalid API key');
 }finally{db.close();}
});
test('API quota is shared and exact at its boundary; expiry and revoked keys fail closed',()=>{
 const {db,team}=fixture();try{const key=createApiKey(db,'owner',team.id,{name:'rate'},1000);for(let n=0;n<600;n++)expect(authenticateApiKey(db,'Bearer '+key.token,2000).remaining).toBe(599-n);
 expect(()=>authenticateApiKey(db,'Bearer '+key.token,2001)).toThrow('API rate limit exceeded');expect(authenticateApiKey(db,'Bearer '+key.token,3602000).remaining).toBe(599);
 const expires=createApiKey(db,'owner',team.id,{name:'expires',expiresAt:5000},1000);expect(()=>authenticateApiKey(db,'Bearer '+expires.token,5000)).toThrow();
 expect(()=>authenticateApiKey(db,null,4000)).toThrow();expect(()=>authenticateApiKey(db,'Bearer nope',4000)).toThrow();
 }finally{db.close();}
});

test('Evumi keys and pre-rename keys retain scope, quota and immediate revocation',()=>{
 const {db,team,site,second}=fixture();try{
  const key=createApiKey(db,'owner',team.id,{name:'before rename',siteIds:[site.id]},1000);
  expect(key.token).toMatch(/^evumi_[A-Za-z0-9_-]{43}$/);
  const legacy=key.token.replace(/^evumi_/,'mizu_');
  db.sqlite.query('UPDATE api_keys SET token_hash=?,prefix=? WHERE id=?').run(createHash('sha256').update(legacy).digest('hex'),legacy.slice(0,13),key.id);
  const access=authenticateApiKey(db,'Bearer '+legacy,1001);
  expect(access).toMatchObject({kind:'stats',siteIds:[site.id],remaining:599});
  expect(apiKeySite(db,access,site.domain).id).toBe(site.id);
  expect(()=>apiKeySite(db,access,second.domain)).toThrow('Site not found');
  expect(()=>authenticateApiKey(db,'Bearer '+key.token,1002)).toThrow('Invalid API key');
  revokeApiKey(db,'owner',team.id,key.id,1003);
  expect(()=>authenticateApiKey(db,'Bearer '+legacy,1004)).toThrow('Invalid API key');
 }finally{db.close();}
});

test('migration 10 preserves old key secrets, quota and read-only scope',async()=>{
 const {mkdtemp,rm}=await import('node:fs/promises'),{tmpdir}=await import('node:os'),{join}=await import('node:path');
 const directory=await mkdtemp(join(tmpdir(),'evumi-key-migration-')),path=join(directory,'control.sqlite');
 let db:ControlDatabase|undefined;
 try{
  db=new ControlDatabase(path);db.sqlite.query('INSERT INTO user(id,name,email,email_verified,image,created_at,updated_at) VALUES (?,?,?,0,NULL,0,0)').run('owner','Owner','migration@example.invalid');
  const team=db.createTeam('owner','Migration'),site=db.createSite('owner',team.id,'migration.test','UTC');
  const key=createApiKey(db,'owner',team.id,{name:'Existing stats',siteIds:[site.id]},1000);authenticateApiKey(db,'Bearer '+key.token,1001);
  // Reconstruct the pre-upgrade schema, including the original token hash and quota row.
  db.sqlite.exec('DROP TABLE site_custom_properties; DROP INDEX sites_team_cursor; ALTER TABLE api_keys DROP COLUMN kind; DELETE FROM schema_migrations WHERE version=10;');db.close();
  db=new ControlDatabase(path);const access=authenticateApiKey(db,'Bearer '+key.token,1002);
  expect(access).toMatchObject({kind:'stats',remaining:598,userId:'owner',teamId:team.id,siteIds:[site.id]});
  expect(listApiKeys(db,'owner',team.id)[0]).toMatchObject({id:key.id,name:key.name,kind:'stats'});
  expect(apiKeySite(db,access,site.domain).id).toBe(site.id);
 }finally{db?.close();await rm(directory,{recursive:true,force:true});}
});
