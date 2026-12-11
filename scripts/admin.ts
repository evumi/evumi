import { ControlDatabase, isInstanceAdmin, resetTwoFactor } from '@evumi/db';
import { config } from '@evumi/shared';
import { ssoBreakGlassIdentifier } from '@evumi/auth/server';
const usage='Usage: bun scripts/admin.ts grant|revoke|status|disable-2fa user@example.com | bun scripts/admin.ts sso-break-glass user@example.com [minutes, 1-60, default 15]';
const [action,email,...rest]=process.argv.slice(2);
if(!['grant','revoke','status','disable-2fa','sso-break-glass'].includes(action||'')||!email||rest.length>(action==='sso-break-glass'?1:0))throw new Error(usage);
const db=new ControlDatabase(config().sqlitePath);
try{
  const user=db.sqlite.query<{id:string;email:string},[string]>('SELECT id,email FROM user WHERE lower(email)=lower(?)').get(email);
  if(!user)throw new Error('Account not found. Register or bootstrap this account first.');
  if(action==='sso-break-glass'){
    // With OIDC_ONLY set, password and email-code sign-in are refused for everyone; this opens a short window for one address
    // (for an identity-provider outage). It needs shell access to the control database, like every action here.
    const minutes=rest[0]===undefined?15:Number(rest[0]);
    if(!Number.isInteger(minutes)||minutes<1||minutes>60)throw new Error(usage);
    const now=Date.now();
    db.sqlite.query('DELETE FROM verification WHERE identifier=?').run(ssoBreakGlassIdentifier(user.email));
    db.sqlite.query('INSERT INTO verification(id,identifier,value,expires_at,created_at,updated_at) VALUES (?,?,?,?,?,?)').run(crypto.randomUUID(),ssoBreakGlassIdentifier(user.email),user.id,now+minutes*60_000,now,now);
    console.log(JSON.stringify({userId:user.id,email:user.email,passwordAndEmailCodeSignInUntil:new Date(now+minutes*60_000).toISOString()}));
    console.error('Password and email-code sign-in are allowed for this address only until then, even with OIDC_ONLY set. Two-factor authentication still applies.');
  }else if(action==='disable-2fa'){
    // Recovery for a lost authenticator. Prints counts only: the secret and backup codes are deleted unread.
    const result=resetTwoFactor(db.sqlite,user.id);
    console.log(JSON.stringify({userId:user.id,email:user.email,twoFactorEnabled:false,wasEnabled:result.wasEnabled,sessionsRevoked:result.sessionsRevoked,trustedDevicesForgotten:result.trustedDevicesForgotten,oauthAccessTokensRevoked:result.accessTokensRevoked,oauthRefreshTokensRevoked:result.refreshTokensRevoked}));
    console.error(result.wasEnabled
      ?'Two-factor authentication is disabled, every session is signed out and the OAuth tokens of MCP clients and SDK hosts are revoked. The user signs in with their password or an email code, can enable it again in Settings → Security, and authorizes those apps again.'
      :'Two-factor authentication was not enabled for this account; its sessions were signed out and its OAuth tokens revoked anyway.');
  }else{
    if(action==='grant')db.sqlite.query('INSERT INTO instance_admins(user_id,granted_at) VALUES (?,?) ON CONFLICT DO NOTHING').run(user.id,Date.now());
    if(action==='revoke')db.sqlite.query('DELETE FROM instance_admins WHERE user_id=?').run(user.id);
    console.log(JSON.stringify({userId:user.id,email:user.email,isAdmin:isInstanceAdmin(db,user.id)}));
  }
}finally{db.close();}
