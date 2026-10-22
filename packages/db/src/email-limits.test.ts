import {expect,test} from 'bun:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ControlDatabase,consumeEmailQuota,emailLimitSettings,saveEmailLimitSettings,adminEmailLimitSettings} from './index';

test('email quota is global, normalized, atomic across connections, persistent and resets at UTC midnight',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'evumi-email-quota-')),path=join(dir,'control.db');
  let first=new ControlDatabase(path),second=new ControlDatabase(path);
  const now=Date.parse('2026-10-16T23:59:59Z');
  try {
    expect(emailLimitSettings(first)).toEqual({enabled:true,dailyLimit:3,resetTimezone:'UTC',teamEmailChannels:3,teamDailyNotificationEmails:20});
    let calls=0;
    const results=await Promise.allSettled(Array.from({length:12},async(_,index)=>{
      consumeEmailQuota(index%2?first:second,index%2?'Recipient@Example.test':' recipient@example.test ',now);
      calls++;await Promise.resolve();
    }));
    expect(calls).toBe(3);expect(results.filter(r=>r.status==='rejected')).toHaveLength(9);
    first.close();first=new ControlDatabase(path);
    expect(()=>consumeEmailQuota(first,'recipient@example.test',now)).toThrow('Daily email limit');
    consumeEmailQuota(first,'other@example.test',now);
    consumeEmailQuota(second,'recipient@example.test',now+1000);
    expect(JSON.stringify(first.sqlite.query('SELECT * FROM email_daily_usage').all())).not.toContain('recipient@example.test');
  } finally {first.close();second.close();rmSync(dir,{recursive:true,force:true});}
});

test('only platform admins can adjust limits and policy changes preserve used quota',()=>{
  const db=new ControlDatabase(':memory:');
  try {
    db.sqlite.query('INSERT INTO user(id,name,email,created_at,updated_at) VALUES (?,?,?,?,?)').run('operator','Operator','op@example.test',1,1);
    expect(()=>adminEmailLimitSettings(db,'operator')).toThrow('需要平台管理员权限');
    expect(()=>saveEmailLimitSettings(db,'operator',{enabled:false,dailyLimit:10})).toThrow();
    db.sqlite.query('INSERT INTO instance_admins VALUES (?,?)').run('operator',1);
    for(const dailyLimit of [0,1001,1.5,'3',null])expect(()=>saveEmailLimitSettings(db,'operator',{enabled:true,dailyLimit})).toThrow();
    consumeEmailQuota(db,'one@example.test');
    saveEmailLimitSettings(db,'operator',{enabled:true,dailyLimit:1});
    expect(()=>consumeEmailQuota(db,'one@example.test')).toThrow('Daily email limit');
    saveEmailLimitSettings(db,'operator',{enabled:false,dailyLimit:1});
    consumeEmailQuota(db,'one@example.test');
    saveEmailLimitSettings(db,'operator',{enabled:true,dailyLimit:3});
    consumeEmailQuota(db,'one@example.test');
    expect(()=>consumeEmailQuota(db,'one@example.test')).toThrow('Daily email limit');
    saveEmailLimitSettings(db,'operator',{enabled:true,dailyLimit:4});
    consumeEmailQuota(db,'one@example.test');
    // Notification limits are optional on save and keep their current values.
    expect(saveEmailLimitSettings(db,'operator',{enabled:true,dailyLimit:4,teamEmailChannels:0,teamDailyNotificationEmails:50}))
      .toMatchObject({teamEmailChannels:0,teamDailyNotificationEmails:50});
    expect(saveEmailLimitSettings(db,'operator',{enabled:true,dailyLimit:5})).toMatchObject({dailyLimit:5,teamEmailChannels:0,teamDailyNotificationEmails:50});
    for(const bad of [{teamEmailChannels:-1},{teamEmailChannels:101},{teamEmailChannels:1.5},{teamDailyNotificationEmails:10001},{teamDailyNotificationEmails:'5'}])
      expect(()=>saveEmailLimitSettings(db,'operator',{enabled:true,dailyLimit:5,...bad})).toThrow();
  } finally {db.close();}
});
