import {expect,test} from 'bun:test';
import {randomBytes} from 'node:crypto';
import {ControlDatabase} from '@evumi/db';
import {TeamGoogleSettings} from './google-settings';
import {GoogleIntegration} from './google';
function fixture(){const db=new ControlDatabase(':memory:');for(const id of ['a','b','viewer'])db.sqlite.query('INSERT INTO user(id,name,email,created_at,updated_at) VALUES (?,?,?,?,?)').run(id,id,id+'@test.example',1,1);const a=db.createTeam('a','A'),b=db.createTeam('b','B');db.sqlite.query('INSERT INTO memberships(team_id,user_id,role) VALUES (?,?,?)').run(a.id,'viewer','viewer');return{db,a,b};}
test('team Google secrets are encrypted, tenant bound and never returned; blank secret only preserves the same client',()=>{
 const {db,a,b}=fixture(),settings=new TeamGoogleSettings(db,randomBytes(32),{clientId:'',clientSecret:''},'https://stats.test');try{
  const result=settings.save('a',a.id,{clientId:'a.apps.googleusercontent.com',clientSecret:'a-secret-value'});
  expect(result.hasSecret).toBe(true);expect(JSON.stringify(result)).not.toContain('a-secret-value');
  const row=db.sqlite.query<{credentials:string},[string]>('SELECT credentials FROM team_google_oauth WHERE team_id=?').get(a.id)!;
  expect(row.credentials).not.toContain('a-secret-value');
  for(const id of ['b','viewer'])expect(()=>settings.status(id,a.id)).toThrow();
  expect(()=>settings.save('b',a.id,{clientId:'evil.apps.googleusercontent.com',clientSecret:'bad'})).toThrow();
  settings.save('a',a.id,{clientId:'a.apps.googleusercontent.com',clientSecret:''});expect(settings.get(a.id).clientSecret).toBe('a-secret-value');
  expect(()=>settings.save('a',a.id,{clientId:'changed.apps.googleusercontent.com'})).toThrow();
  expect(settings.status('b',b.id).configured).toBe(false);
  db.sqlite.query('INSERT INTO team_google_oauth VALUES (?,?,?,?)').run(b.id,row.credentials,1,'b');
  expect(()=>settings.get(b.id)).toThrow('无法读取团队');
 }finally{db.close();}
});
test('Google OAuth uses team credentials and rejects an in-flight client change without exchanging its code',async()=>{
 const previous=process.env.TOKEN_ENCRYPTION_KEY;process.env.TOKEN_ENCRYPTION_KEY=randomBytes(32).toString('base64');
 const {db,a,b}=fixture(),calls:{url:string;body:string}[]=[];
 try{
  const google=new GoogleIntegration(db,'https://stats.test',async(url,init)=>{calls.push({url,body:String(init?.body)});return Response.json({access_token:'test-access',refresh_token:'test-refresh',expires_in:3600,scope:'https://www.googleapis.com/auth/webmasters.readonly'});});
  const site=db.createSite('a',a.id,'a.test','UTC');
  google.settings.save('a',a.id,{clientId:'a.apps.googleusercontent.com',clientSecret:'a-secret'});
  google.settings.save('b',b.id,{clientId:'b.apps.googleusercontent.com',clientSecret:'b-secret'});
  const auth=new URL(google.start('a',site.id).url);expect(auth.searchParams.get('client_id')).toBe('a.apps.googleusercontent.com');
  await google.callbackResult('a',{state:auth.searchParams.get('state')!,code:'one-use-code'});
  expect(calls).toHaveLength(1);const fields=new URLSearchParams(calls[0]!.body);expect(fields.get('client_id')).toBe('a.apps.googleusercontent.com');expect(fields.get('client_secret')).toBe('a-secret');
  expect(google.status('a',site.id).connected).toBe(true);
  const inflight=new URL(google.start('a',site.id).url);
  google.settings.save('a',a.id,{clientId:'new.apps.googleusercontent.com',clientSecret:'new-secret'});
  expect(google.status('a',site.id)).toMatchObject({connected:false,needsReconnect:true});
  await expect(google.callbackResult('a',{state:inflight.searchParams.get('state')!,code:'stale-code'})).rejects.toThrow();expect(calls).toHaveLength(1);
 }finally{db.close();if(previous===undefined)delete process.env.TOKEN_ENCRYPTION_KEY;else process.env.TOKEN_ENCRYPTION_KEY=previous;}
});
