import { ControlDatabase, isInstanceAdmin, resetTwoFactor } from '@evumi/db';
import { config } from '@evumi/shared';
const usage='Usage: bun scripts/admin.ts grant|revoke|status|disable-2fa user@example.com';
const [action,email,...rest]=process.argv.slice(2);
if(!['grant','revoke','status','disable-2fa'].includes(action||'')||!email||rest.length)throw new Error(usage);
const db=new ControlDatabase(config().sqlitePath);
try{
  const user=db.sqlite.query<{id:string;email:string},[string]>('SELECT id,email FROM user WHERE lower(email)=lower(?)').get(email);
  if(!user)throw new Error('Account not found. Register or bootstrap this account first.');
  if(action==='disable-2fa'){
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
