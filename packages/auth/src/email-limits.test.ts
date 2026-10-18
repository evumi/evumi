import {expect,test} from 'bun:test';
import {ControlDatabase} from '@evumi/db';
import {createAuth} from './server';
import type {OtpMessage,InvitationMessage} from './email';

test('invitations, OTP and password reset share one recipient allowance and return 429 without replacing the last sent code',async()=>{
  const db=new ControlDatabase(':memory:'),origin='http://localhost:8787',authSecret=crypto.randomUUID()+crypto.randomUUID();
  try {
    const bootstrap=createAuth(db,{appUrl:origin,authSecret,allowSignup:true,sendOtp:null,sendInvitation:null});
    await bootstrap.api.signUpEmail({body:{name:'Recipient',email:'recipient@example.test',password:crypto.randomUUID()}});
    const otp:OtpMessage[]=[],invitations:InvitationMessage[]=[];
    const auth=createAuth(db,{appUrl:origin,authSecret,allowSignup:true,sendOtp:async m=>{otp.push(m);},sendInvitation:async m=>{invitations.push(m);}});
    const request=(path:string,body:unknown,cookie='')=>auth.handler(new Request(origin+'/api/auth'+path,{method:'POST',headers:{origin,'content-type':'application/json',cookie,'x-evumi-client-ip':`198.18.${Math.random()*256|0}.${Math.random()*256|0}`},body:JSON.stringify(body)}));
    const signup=await bootstrap.handler(new Request(origin+'/api/auth/sign-up/email',{method:'POST',headers:{origin,'content-type':'application/json','x-evumi-client-ip':`198.18.${Math.random()*256|0}.${Math.random()*256|0}`},body:JSON.stringify({name:'Inviter',email:'inviter@example.test',password:'local-test-password'})}));
    const inviter=await signup.json(),session=signup.headers.getSetCookie().map(v=>v.split(';')[0]).join('; ');
    const body={organizationId:db.teams(inviter.user.id)[0]!.id,email:'recipient@example.test',role:'viewer'};
    expect((await request('/organization/invite-member',body,session)).status).toBe(200);
    expect((await request('/email-otp/send-verification-otp',{email:'Recipient@Example.test',type:'sign-in'})).status).toBe(200);
    const lastCode=otp.at(-1)!.otp;
    expect((await request('/email-otp/request-password-reset',{email:body.email})).status).toBe(200);
    const before=JSON.stringify(db.sqlite.query('SELECT * FROM verification ORDER BY id').all());
    const denied=await request('/email-otp/send-verification-otp',{email:body.email,type:'sign-in'});
    expect(denied.status).toBe(429);expect((await denied.json()).code).toBe('EMAIL_DAILY_LIMIT');
    expect(JSON.stringify(db.sqlite.query('SELECT * FROM verification ORDER BY id').all())).toBe(before);
    const resend=await request('/organization/invite-member',{...body,resend:true},session);
    expect(resend.status).toBe(429);expect((await resend.json()).code).toBe('EMAIL_DAILY_LIMIT');
    expect(otp).toHaveLength(2);expect(invitations).toHaveLength(1);
    expect((await request('/sign-in/email-otp',{email:body.email,otp:lastCode})).status).toBe(200);
    // A distinct recipient is unaffected, even when the inviter is unchanged.
    expect((await request('/organization/invite-member',{...body,email:'other@example.test'},session)).status).toBe(200);
    expect(invitations).toHaveLength(2);
  } finally {db.close();}
});
