import { createHash } from 'node:crypto';
import type { ControlDatabase } from '@evumi/db';
import { HttpError, object } from '@evumi/shared';
import { seal, unseal } from './sealed-credentials';
export type GoogleClient = { clientId:string; clientSecret:string };
export const clientBinding=(client:GoogleClient)=>createHash('sha256').update(JSON.stringify(client)).digest('hex');
export class TeamGoogleSettings {
  constructor(private db:ControlDatabase,private key:Buffer,private fallback:GoogleClient,private appUrl:string){}
  get(teamId:string):GoogleClient {
    const row=this.db.sqlite.query<{credentials:string},[string]>('SELECT credentials FROM team_google_oauth WHERE team_id=?').get(teamId);
    if(row){
      this.requireKey();
      try{return unseal<GoogleClient>(row.credentials,this.key,`team-google:${teamId}`);}
      catch{throw new HttpError(503,'无法读取团队 Google 配置，请检查服务器加密密钥。');}
    }
    return this.fallback;
  }
  requireKey(){if(this.key.length!==32)throw new HttpError(503,'服务器尚未配置 TOKEN_ENCRYPTION_KEY，暂时无法安全保存 Google 凭证。');}
  configured(teamId:string){const client=this.get(teamId);return !!(this.key.length===32&&client.clientId&&client.clientSecret);}
  status(userId:string,teamId:string){
    this.db.requireTeamAdmin(userId,teamId);
    const row=this.db.sqlite.query<{updated_at:number},[string]>('SELECT updated_at FROM team_google_oauth WHERE team_id=?').get(teamId),client=this.get(teamId);
    return {clientId:client.clientId,hasSecret:!!client.clientSecret,configured:this.configured(teamId),canSave:this.key.length===32,source:row?'team':client.clientId?'server':'none',updatedAt:row?.updated_at||null,callbackUrl:new URL('/api/integrations/google/callback',this.appUrl).href};
  }
  save(userId:string,teamId:string,input:unknown){
    this.db.requireTeamAdmin(userId,teamId);this.requireKey();const data=object(input);
    if(Object.keys(data).some(k=>!['clientId','clientSecret'].includes(k)))throw new HttpError(400,'未知的 Google 配置字段');
    if(typeof data.clientId!=='string'||! /^[A-Za-z0-9_-]+\.apps\.googleusercontent\.com$/.test(data.clientId.trim())||data.clientId.length>512)throw new HttpError(400,'请输入 Google Web 应用的完整 Client ID');
    if(data.clientSecret!==undefined&&(typeof data.clientSecret!=='string'||data.clientSecret.length>4096||/\s/.test(data.clientSecret)))throw new HttpError(400,'Client Secret 格式无效');
    return this.db.sqlite.transaction(()=>{
      const previous=this.get(teamId),clientId=data.clientId as string;
      const clientSecret=(data.clientSecret as string|undefined)||((clientId.trim()===previous.clientId)?previous.clientSecret:'');
      if(!clientSecret)throw new HttpError(400,'首次配置或更换 Client ID 时需要填写 Client Secret');
      const credentials=seal({clientId:clientId.trim(),clientSecret},this.key,`team-google:${teamId}`);
      this.db.sqlite.query('INSERT INTO team_google_oauth(team_id,credentials,updated_at,updated_by) VALUES (?,?,?,?) ON CONFLICT(team_id) DO UPDATE SET credentials=excluded.credentials,updated_at=excluded.updated_at,updated_by=excluded.updated_by').run(teamId,credentials,Date.now(),userId);
      return this.status(userId,teamId);
    })();
  }
}
