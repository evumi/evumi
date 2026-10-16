import {expect,test} from 'bun:test';
import {ControlDatabase} from '@evumi/db';
import {createAuth} from './server';
function fixture(){
 const db=new ControlDatabase(':memory:'),origin='http://localhost:8787';
 const auth=createAuth(db,{appUrl:origin,authSecret:crypto.randomUUID()+crypto.randomUUID(),allowSignup:true,sendOtp:null});
 const request=(path:string,body?:unknown,cookie='')=>auth.handler(new Request(origin+'/api/auth'+path,{method:body?'POST':'GET',headers:{origin,'content-type':'application/json',cookie},...(body?{body:JSON.stringify(body)}:{})}));
 const cookie=(r:Response)=>r.headers.getSetCookie().map(x=>x.split(';')[0]).join('; ');
 const signup=async(email:string)=>{const response=await request('/sign-up/email',{name:email,password:'test-password-before',email});expect(response.status).toBe(200);return {user:(await response.json()).user,cookie:cookie(response)};};
 return{db,request,cookie,signup};
}
test('profile validation and password changes preserve identity and revoke other sessions',async()=>{
 const f=fixture();try{
  const owner=await f.signup('owner@example.test');
  expect((await f.request('/update-user',{name:'   '},owner.cookie)).ok).toBe(false);
  expect((await f.request('/update-user',{name:'  Edited Name  '},owner.cookie)).ok).toBe(true);
  expect((await (await f.request('/get-session',undefined,owner.cookie)).json()).user.name).toBe('Edited Name');
  const second=await f.request('/sign-in/email',{email:owner.user.email,password:'test-password-before'}),secondCookie=f.cookie(second);
  expect((await f.request('/change-password',{currentPassword:'wrong-password',newPassword:'test-password-after',revokeOtherSessions:true},owner.cookie)).ok).toBe(false);
  const changed=await f.request('/change-password',{currentPassword:'test-password-before',newPassword:'test-password-after',revokeOtherSessions:true},owner.cookie);expect(changed.status).toBe(200);
  expect(await (await f.request('/get-session',undefined,secondCookie)).json()).toBeNull();
  expect((await f.request('/sign-in/email',{email:owner.user.email,password:'test-password-before'})).ok).toBe(false);
  const login=await f.request('/sign-in/email',{email:owner.user.email,password:'test-password-after'});expect((await login.json()).user.id).toBe(owner.user.id);
 }finally{f.db.close();}
});
test('organization details and invitations remain role and recipient bound',async()=>{
 const f=fixture();try{
  const owner=await f.signup('owner@example.test'),viewer=await f.signup('viewer@example.test'),invitee=await f.signup('invitee@example.test');
  const team=f.db.teams(owner.user.id)[0]!;
  f.db.sqlite.query('INSERT INTO memberships(team_id,user_id,role) VALUES (?,?,?)').run(team.id,viewer.user.id,'viewer');
  const update=(cookie:string,data:object)=>f.request('/organization/update',{organizationId:team.id,data},cookie);
  expect((await update(viewer.cookie,{name:'Denied'})).ok).toBe(false);
  expect((await update(owner.cookie,{name:'  Updated Team ',logo:'https://example.com/logo.png'})).ok).toBe(true);
  expect((await update(owner.cookie,{logo:'javascript:alert(1)'})).ok).toBe(false);
  expect((await update(owner.cookie,{logo:'https://user:secret@example.com/logo'})).ok).toBe(false);
  expect(f.db.sqlite.query('SELECT name,logo FROM teams WHERE id=?').get(team.id)).toEqual({name:'Updated Team',logo:'https://example.com/logo.png'});
  const created=await f.request('/organization/invite-member',{organizationId:team.id,email:invitee.user.email,role:'editor'},owner.cookie);expect(created.status).toBe(200);const invite=await created.json();
  expect((await f.request('/organization/accept-invitation',{invitationId:invite.id},viewer.cookie)).ok).toBe(false);
  expect((await f.request('/organization/accept-invitation',{invitationId:invite.id},invitee.cookie)).ok).toBe(true);
  expect(f.db.teamRole(invitee.user.id,team.id)).toBe('editor');
  const member=f.db.sqlite.query<{id:string},[string,string]>('SELECT id FROM memberships WHERE team_id=? AND user_id=?').get(team.id,invitee.user.id)!;
  expect((await f.request('/organization/update-member-role',{organizationId:team.id,memberId:member.id,role:'viewer'},owner.cookie)).ok).toBe(true);
  expect(f.db.teamRole(invitee.user.id,team.id)).toBe('viewer');
  expect((await f.request('/organization/remove-member',{organizationId:team.id,memberIdOrEmail:member.id},owner.cookie)).ok).toBe(true);
  expect(()=>f.db.teamRole(invitee.user.id,team.id)).toThrow();
 }finally{f.db.close();}
});

test('Oreo avatar settings persist through Better Auth and reject arbitrary image payloads',async()=>{
 const f=fixture();try{
  const owner=await f.signup('avatar@example.test');
  const image='oreo:nova:aurora-pink:example-variant';
  expect((await f.request('/update-user',{image},owner.cookie)).status).toBe(200);
  expect((await (await f.request('/get-session',undefined,owner.cookie)).json()).user.image).toBe(image);
  for(const invalid of ['https://example.com/avatar.png','data:image/svg+xml,<svg/>','oreo:invalid:rose-milk:seed','oreo:bloom:unknown:seed','oreo:nova:aurora-pink:<script>']) {
   expect((await f.request('/update-user',{image:invalid},owner.cookie)).status).toBe(400);
  }
  expect((await (await f.request('/get-session',undefined,owner.cookie)).json()).user.image).toBe(image);
 }finally{f.db.close();}
});
