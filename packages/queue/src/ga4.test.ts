import { expect, test } from 'bun:test';
import { Ga4Queue, ga4Worker } from './ga4';
import { HttpError } from '@evumi/shared';
const url=(process.env.EVUMI_GA4_TEST_REDIS || process.env.MIZU_GA4_TEST_REDIS);
if(url&&!/^redis:\/\/(127\.0\.0\.1|localhost):\d+\/\d+$/.test(url))throw Error('Dedicated local Redis required');
const integration=test.skipIf(!url);
async function until(check:()=>Promise<boolean>){const limit=Date.now()+8000;while(Date.now()<limit){if(await check())return;await Bun.sleep(25);}throw Error('Queue transition timeout');}
integration('GA4 queue uses global concurrency, quota delay, manual auth retry and ID-only payloads',async()=>{
 const queue=new Ga4Queue(url!);let active=0,max=0,deny=true,quota=true;
 const consume=async(job:{id:string})=>{active++;max=Math.max(max,active);try{await Bun.sleep(40);if(job.id==='auth'&&deny)throw new HttpError(401,'reauthorize');if(job.id==='quota'&&quota){const e=new HttpError(429,'quota') as HttpError&{retryAfter:number};e.retryAfter=120000;throw e;}return 'done';}finally{active--;}};
 const a=ga4Worker(url!,consume),b=ga4Worker(url!,consume);
 try{
  for(const id of ['one','two','auth','quota'])await queue.add({id,teamId:'test-team',siteId:'test-site'});
  await until(async()=>await queue.state('one')==='completed'&&await queue.state('two')==='completed'&&await queue.state('auth')==='failed'&&await queue.state('quota')==='delayed');
  expect(max).toBe(1);const auth=(await queue.queue.getJob('auth'))!,limited=(await queue.queue.getJob('quota'))!;expect(auth.attemptsMade).toBe(1);expect(limited.delay).toBeGreaterThanOrEqual(120000);expect(Object.keys(limited.data).sort()).toEqual(['id','siteId','teamId']);
  deny=false;quota=false;await queue.retry('auth');await limited.promote();await until(async()=>await queue.state('auth')==='completed'&&await queue.state('quota')==='completed');expect(await queue.state('auth')).toBe('completed');
 }finally{await a.close();await b.close();await queue.queue.obliterate({force:true});await queue.close();}
});
