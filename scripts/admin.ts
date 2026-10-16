import { ControlDatabase, isInstanceAdmin } from '@evumi/db';
import { config } from '@evumi/shared';
const [action,email,...rest]=process.argv.slice(2);
if(!['grant','revoke','status'].includes(action||'')||!email||rest.length)throw new Error('Usage: bun scripts/admin.ts grant|revoke|status user@example.com');
const db=new ControlDatabase(config().sqlitePath);
try{
  const user=db.sqlite.query<{id:string;email:string},[string]>('SELECT id,email FROM user WHERE lower(email)=lower(?)').get(email);
  if(!user)throw new Error('Account not found. Register or bootstrap this account first.');
  if(action==='grant')db.sqlite.query('INSERT INTO instance_admins(user_id,granted_at) VALUES (?,?) ON CONFLICT DO NOTHING').run(user.id,Date.now());
  if(action==='revoke')db.sqlite.query('DELETE FROM instance_admins WHERE user_id=?').run(user.id);
  console.log(JSON.stringify({userId:user.id,email:user.email,isAdmin:isInstanceAdmin(db,user.id)}));
}finally{db.close();}
