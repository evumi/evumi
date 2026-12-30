import { Queue, Worker, UnrecoverableError } from 'bullmq';
import { abortWorker, redis } from './index';
import { outage } from './outage';
import { HttpError } from '@evumi/shared';
export type Ga4Job={id:string;siteId:string;teamId:string};
const name='mizu-ga4-download-v1';
export class Ga4Queue {
 private connection;readonly queue:Queue<Ga4Job>;
 constructor(url:string){this.connection=redis(url);this.connection.on('error',()=>{});this.queue=new Queue(name,{connection:this.connection,defaultJobOptions:{attempts:5,backoff:{type:'ga4-quota'},removeOnComplete:{age:7*86400,count:500},removeOnFail:false}});this.queue.on('error',()=>{});}
 async add(job:Ga4Job){await this.queue.setGlobalConcurrency(1);await this.queue.add('download',job,{jobId:job.id});}
 async state(id:string){const job=await this.queue.getJob(id);return job?await job.getState():'pending-dispatch';}
 async retry(id:string){const job=await this.queue.getJob(id);if(!job||await job.getState()!=='failed')throw new HttpError(409,'Only failed imports can be retried');await job.retry('failed',{resetAttemptsMade:true,resetAttemptsStarted:true});}
 async remove(id:string){const job=await this.queue.getJob(id);if(!job)return;if(await job.getState()==='active')throw new HttpError(409,'下载进行中，请先断开 GA4 连接或稍后移除');try{await job.remove();}catch{throw new HttpError(409,'任务仍在处理中，请稍后重试');}}
 async close(){await this.queue.close();this.connection.disconnect();}
 abort(){this.connection.disconnect();}
}
export function ga4Worker(url:string,consume:(job:Ga4Job)=>Promise<unknown>){
 const connection=redis(url,true);connection.on('error',()=>{});
 const worker=new Worker<Ga4Job>(name,async job=>{try{return await consume(job.data);}catch(e){if(e instanceof HttpError&&[400,401,403,409,413,422].includes(e.status))throw new UnrecoverableError(e.message);throw e;}},{connection,concurrency:1,settings:{backoffStrategy:(attempts,_type,error)=>Math.min(3600000,Math.max(60000*2**Math.min(attempts-1,5),Number((error as Error&{retryAfter?:number}).retryAfter)||0))}});
 const down=outage('GA4 worker connection',0);worker.on('error',error=>down.fail(error));connection.on('ready',()=>down.ok());worker.on('failed',job=>console.error('GA4 import failed',job?.id));
 return {close:async()=>{await worker.close();connection.disconnect();},abort:()=>{abortWorker(worker);connection.disconnect();}};
}
