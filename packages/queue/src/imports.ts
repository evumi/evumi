import { Queue, Worker } from 'bullmq';
import { abortWorker, redis } from './index';
import { outage } from './outage';
import { HttpError } from '@evumi/shared';
export type ImportJob = { id:string; teamId:string; siteId:string; manifestSha256:string; kind?:'ce' };
const name = 'mizu-imports-v1';
/** Moves the spool to where analytics can read it when they do not share a volume. */
export type ImportSpoolHooks = { beforeAdd(job:ImportJob):Promise<unknown>; afterRemove(id:string):Promise<unknown> };
export class ImportQueue {
  private connection;
  readonly queue:Queue<ImportJob>;
  constructor(url:string, private readonly spool?:ImportSpoolHooks) {
    this.connection=redis(url); this.connection.on('error',()=>{});
    this.queue=new Queue(name,{connection:this.connection,defaultJobOptions:{attempts:3,backoff:{type:'exponential',delay:5000},removeOnComplete:{age:7*86400,count:500},removeOnFail:false}});
    this.queue.on('error',()=>{});
  }
  async add(job:ImportJob) { await this.spool?.beforeAdd(job); await this.queue.setGlobalConcurrency(1); await this.queue.add(job.kind ?? 'csv',job,{jobId:job.id}); }
  async state(id:string) { const job=await this.queue.getJob(id); return job ? {state:await job.getState(),error:job.failedReason ? '导入校验或处理失败，请检查文件后重试。' : null} : {state:'pending-dispatch',error:null}; }
  async retry(id:string) {
    const job=await this.queue.getJob(id); if(!job || await job.getState()!=='failed') throw new HttpError(409,'Only failed imports can be retried');
    await job.retry('failed',{resetAttemptsMade:true,resetAttemptsStarted:true});
  }
  async remove(id:string) {
    const job=await this.queue.getJob(id);
    if(job){
      if(await job.getState()==='active')throw new HttpError(409,'Import is processing; wait before removing it');
      try {await job.remove();} catch {throw new HttpError(409,'Import is processing; try again shortly');}
    }
    await this.spool?.afterRemove(id).catch(()=>console.error('Unable to remove remote import spool'));
  }
  async close(){await this.queue.close();this.connection.disconnect();}
  abort(){this.connection.disconnect();}
}
export function importWorker(url:string,consume:(job:ImportJob)=>Promise<unknown>) {
  const connection=redis(url,true);connection.on('error',()=>{});
  const worker=new Worker<ImportJob>(name,job=>consume(job.data),{connection,concurrency:1});
  const down=outage('Import worker connection',0);
  worker.on('error',error=>down.fail(error));connection.on('ready',()=>down.ok());
  worker.on('failed',job=>console.error('Import job failed',job?.id));
  return {close:async()=>{await worker.close();connection.disconnect();},abort:()=>{abortWorker(worker);connection.disconnect();}};
}
