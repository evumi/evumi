import { migrationRequest } from './migration-http';
import { Elysia } from 'elysia';
import { validRetentionRequest, validRetentionDays, validOptionalCurrency, validExchangeRates, type BotCategory, type BreakdownOrder } from '@evumi/shared';
import { timingSafeEqual } from 'node:crypto';
import { availableParallelism } from 'node:os';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { AnalyticsStore, storageFromEnv, migrationLimitsFromEnv } from '@evumi/analytics';
import { ingestWorker, importWorker, botWorker, IngestQueue } from '@evumi/queue';
import { loadImportSource } from '@evumi/imports';
import { loadCeImportSource } from '@evumi/imports/ce';
import { remoteSpool } from '@evumi/imports/remote-spool';
import { objectStoreFromEnv } from '@evumi/shared/object-store';
import { openStage } from '@evumi/shared/runtime-cleanup';
import { settleOrAbort } from '@evumi/shared/shutdown';
import { config, HttpError, validateReport, object, string, validDimension, type GoalDefinition, type Receipt, type StatsV1Endpoint } from '@evumi/shared';

export function createAnalyticsRuntime(
  cfg: ReturnType<typeof config>,
  options: { startConsumers?: boolean } = {},
) {
  const migrationMode = process.env.EVUMI_MIGRATION_MODE;
  const migrationSecret = process.env.EVUMI_MIGRATION_SECRET || '';
  if (migrationMode && !['source','receiver'].includes(migrationMode)) throw new Error('Invalid EVUMI_MIGRATION_MODE');
  if (migrationMode && (migrationSecret.length < 32 || migrationSecret === cfg.internalSecret)) throw new Error('A separate migration secret of at least 32 characters is required');
  // Malformed limits stop startup here, before any database is opened.
  const migrationLimits = migrationMode ? migrationLimitsFromEnv() : {};
  let store: AnalyticsStore;
  let consumer: ReturnType<typeof ingestWorker<Receipt>> | undefined;
  let humanQueue: IngestQueue | undefined;
  let bots: ReturnType<typeof botWorker> | undefined;
  let importer: ReturnType<typeof importWorker> | undefined;
  let app: Elysia<any, any, any, any, any, any, any>;
  async function stopConsumers() {
    await importer?.close(); importer = undefined;
    await bots?.close(); bots = undefined;
    await humanQueue?.close(); humanQueue = undefined;
    await consumer?.close(); consumer = undefined;
  }
  let closed = false;
  // Reports still running when the store closes have lost their readers; they must not delay it.
  // One controller per running request: AbortSignal.any() on a shared signal is never freed by Bun.
  const reports = new Set<AbortController>();
  let reportsStopped = false;
  return {
    async prepareCutover() {
      if (migrationMode !== 'source') throw new Error('Online cutover requires a migration source');
      const { storageCutoverFromEnv } = await import('@evumi/shared/storage-cutover');
      const cutover = storageCutoverFromEnv('analytics');
      if (!cutover) throw new Error('Storage cutover is not configured');
      await cutover.assertPreparing();
    },
    async quiesce() {
      await stopConsumers();
      await store.health();
    },
    cutoverRequest(request: Request) {
      if (new URL(request.url).pathname !== '/migration' || migrationMode !== 'source' || closed) return;
      return migrationRequest(request, store, cfg.internalSecret, migrationSecret);
    },
    async open(holds: () => boolean = () => true) {
const envInt = (name: string, fallback: number, min: number, max: number): number => {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  if (!/^\d+$/.test(raw)) throw new Error(`${name} must be an integer between ${min} and ${max}`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
};
const optionalEnvInt = (name: string, min: number, max: number): number | undefined => {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return undefined;
  return envInt(name, min, min, max);
};
const maxPending = optionalEnvInt('ANALYTICS_MAX_PENDING', 16, 4096);
const dedupCacheMb = optionalEnvInt('INGEST_DEDUP_CACHE_MB', 1, 256);
const sessionCacheMax = optionalEnvInt('INGEST_SESSION_CACHE_MAX', 100, 5_000_000);
const coldArchiveDays = optionalEnvInt('DUCKDB_COLD_ARCHIVE_DAYS', 1, 3650);
store = await openStage('storage', () => AnalyticsStore.open(cfg.dataDir, {
  storage: storageFromEnv(),
  ...(migrationMode ? {migration:{mode:migrationMode as "source"|"receiver",...migrationLimits}} : {}),
  extensionDirectory: process.env.DUCKDB_EXTENSION_DIRECTORY,
  memoryLimit: process.env.DUCKDB_MEMORY_LIMIT || '256MB',
  threads: envInt('DUCKDB_THREADS', Math.max(1, Math.min(4, availableParallelism())), 1, 128),
  maxAttached: envInt('DUCKDB_MAX_ATTACHED', 4, 1, 64),
  ...(process.env.DUCKDB_CHECKPOINT_THRESHOLD ? { checkpointThreshold: process.env.DUCKDB_CHECKPOINT_THRESHOLD } : {}),
  ...(process.env.DUCKDB_MAX_TEMP_SIZE ? { maxTempDirectorySize: process.env.DUCKDB_MAX_TEMP_SIZE } : {}),
  ...(maxPending !== undefined ? { maxPending } : {}),
  ...(dedupCacheMb !== undefined ? { dedupCacheBytes: dedupCacheMb * 1024 * 1024 } : {}),
  ...(sessionCacheMax !== undefined ? { sessionCacheMax } : {}),
  ...(coldArchiveDays !== undefined ? { coldArchiveDays } : {}),
}));
// Consumers write; a lease lost while the store opened must not start them.
if (!holds()) throw new Error('Lease lost while opening');
// Sweep orphaned per-import temp directories left behind by an earlier crash before imports run.
if (migrationMode !== 'receiver') {
  await rm(join(cfg.dataDir, 'import-work'), { recursive: true, force: true }).catch(() => {});
}
if (migrationMode !== 'receiver' && options.startConsumers !== false) {
consumer = ingestWorker<Receipt>(cfg.redisUrl, batch => store.ingest(batch), {
  consumeMany: batches => store.ingestMany(batches),
});
humanQueue = new IngestQueue(cfg.redisUrl);
bots = botWorker(cfg.redisUrl, batch => store.ingestBots(batch), async () => (await humanQueue!.pendingCount()) > 0);
// Only multi-node mode: a single node keeps its spools on its volume as before.
const objectStore=process.env.EVUMI_OWNERSHIP==='redis'?objectStoreFromEnv():null;
const spool=objectStore?remoteSpool(objectStore):undefined;
const stage=async(job:Parameters<Parameters<typeof importWorker>[1]>[0])=>{if(job.kind==='ce'){const source=await loadCeImportSource(cfg.importsDir,job);return store.stageCeImport(source.spec,source.directory);}const source=await loadImportSource(cfg.importsDir,job);return store.stageImport(source.spec,source.sources,{umami:source.umami});};
importer=importWorker(cfg.redisUrl,async job=>{
  if(!spool)return stage(job);
  // The app uploaded the spool before enqueueing; the local copy is temporary on this node.
  await spool.download(cfg.importsDir,job.id);
  try{const result=await stage(job);await spool.remove(job.id).catch(()=>console.error('Unable to remove remote import spool'));return result;}
  finally{await spool.removeLocal(cfg.importsDir,job.id).catch(()=>{});}
});
}
function importScope(body:unknown){const v=object(body);return {teamId:string(v.teamId,'team',200),siteId:string(v.siteId,'site',200),id:typeof v.id==='string'?v.id:''};}
function importPolicy(body:unknown){const policy=object(body).nativePolicy;if(policy!==undefined&&policy!=='preserve-sequences')throw new HttpError(422,'Invalid native event policy');return {nativePolicy:policy as 'preserve-sequences'|undefined};}
app = new Elysia({ systemRouter: false })
  .onBeforeHandle(({ request }) => {
    const token = Buffer.from(request.headers.get('authorization') || ''); const expected = Buffer.from(`Bearer ${cfg.internalSecret}`);
    if (token.length !== expected.length || !timingSafeEqual(token, expected)) return new Response('Unauthorized', { status: 401 });
  })
  .onError(({ error, set }) => {
    const resolved = error instanceof HttpError ? error : error instanceof Error && error.cause instanceof HttpError ? error.cause : error;
    set.status = resolved instanceof HttpError ? resolved.status : 500;
    return { error: resolved instanceof HttpError ? resolved.message : 'Analytics operation failed' };
  })
  .get('/health', () => store.health())
  // Internal operator API: no corresponding public application route.
  .post('/maintenance/dimensions', ({body}) => store.repairDimensions(validateReport(body), object(body).repair))
  .post('/maintenance/clock', ({body}) => store.repairClock(validateReport(body), object(body).repair))
  .post('/stats/query',({body})=>{
    const v=object(body);
    const reportingCurrency=validOptionalCurrency(v.reportingCurrency);
    const exchangeRates=v.exchangeRates===undefined?undefined:validExchangeRates(v.exchangeRates,reportingCurrency);
    return store.statsQuery({
      teamId:string(v.teamId,'teamId'),
      siteId:string(v.siteId,'siteId'),
      timezone:string(v.timezone,'timezone'),
      ...(reportingCurrency?{reportingCurrency}:{}),
      ...(exchangeRates&&Object.keys(exchangeRates).length?{exchangeRates}:{}),
    },v.query,v.goals as GoalDefinition[]);
  })
  .post('/retention',({body})=>{
    const v=object(body);
    const req=validRetentionRequest(v);
    const identityMode=v.identityMode==='browser'?'browser':'cookieless';
    return store.retention({...validateReport({...v,interval:undefined}),...req,identityMode});
  })
  .post('/lifecycle/delete-site',({body})=>{
    const v=object(body);
    return store.deleteSiteData(string(v.teamId,'teamId',200),string(v.siteId,'siteId',200));
  })
  .post('/lifecycle/prune-retention',({body})=>{
    const v=object(body);
    const days=validRetentionDays(v.retentionDays);
    if(days===null)throw new HttpError(400,'retentionDays must be a positive number to prune');
    return store.pruneSiteRetention(string(v.teamId,'teamId',200),string(v.siteId,'siteId',200),days,typeof v.now==='number'?v.now:undefined);
  })
  .post('/lifecycle/archive-cold',({body})=>{
    const v=object(body);
    const intParam=(raw:unknown,name:string,min:number,max:number)=>{
      if(typeof raw!=='number'||!Number.isInteger(raw)||raw<min||raw>max)
        throw new HttpError(400,`${name} must be an integer between ${min} and ${max}`);
      return raw;
    };
    const hotRetentionDays=v.hotRetentionDays===undefined?undefined:intParam(v.hotRetentionDays,'hotRetentionDays',1,3650);
    const maxDaysPerRun=v.maxDaysPerRun===undefined?undefined:intParam(v.maxDaysPerRun,'maxDaysPerRun',1,90);
    let now:number|undefined;
    if(v.now!==undefined){
      if(typeof v.now!=='number'||!Number.isSafeInteger(v.now)||v.now<0||v.now>8_640_000_000_000_000)
        throw new HttpError(400,'now must be a valid epoch millisecond integer');
      now=v.now;
    }
    return store.archiveColdDays(string(v.teamId,'teamId',200),{
      ...(hotRetentionDays===undefined?{}:{hotRetentionDays}),
      ...(now===undefined?{}:{now}),
      ...(maxDaysPerRun===undefined?{}:{maxDaysPerRun}),
    });
  })
  .post('/lifecycle/compact-cold',({body})=>{
    const v=object(body);
    let maxPartitionsPerRun=8;
    if(v.maxPartitionsPerRun!==undefined){
      if(typeof v.maxPartitionsPerRun!=='number'||!Number.isInteger(v.maxPartitionsPerRun)||v.maxPartitionsPerRun<1||v.maxPartitionsPerRun>64)
        throw new HttpError(400,'maxPartitionsPerRun must be an integer between 1 and 64');
      maxPartitionsPerRun=v.maxPartitionsPerRun;
    }
    return store.compactColdPartitions(string(v.teamId,'teamId',200),maxPartitionsPerRun);
  })
  .post('/lifecycle/cold-stats',({body})=>{
    const v=object(body);
    return store.coldTierStats(string(v.teamId,'teamId',200));
  })
  .post('/lifecycle/export-plausible',({body})=>{
    const v=object(body);
    return store.exportPlausibleCsvTables(string(v.teamId,'teamId',200),string(v.siteId,'siteId',200),{start:Number(v.start),end:Number(v.end),timezone:string(v.timezone,'timezone',100)});
  })
  .post('/lifecycle/export-events',({body})=>{
    const v=object(body);
    const fmt=v.format==='ndjson'?'ndjson':'csv';
    const hiddenProperties=v.hiddenProperties===undefined?undefined:v.hiddenProperties as string[];
    return store.exportRawEvents(string(v.teamId,'teamId',200),string(v.siteId,'siteId',200),{start:Number(v.start),end:Number(v.end)},fmt,v.limit===undefined?undefined:Number(v.limit),hiddenProperties);
  })
  .post('/lifecycle/export-breakdown',({body})=>{
    const v=object(body);
    return store.exportFullBreakdownCsv(validateReport(body),{dimension:validDimension(v.dimension),search:typeof v.search==='string'?v.search:'',limit:v.limit===undefined?undefined:Number(v.limit),sort:v.sort as BreakdownOrder['sort']|undefined,direction:v.direction as BreakdownOrder['direction']|undefined});
  })
  .post('/stats/v1',({body})=>{const v=object(body);return store.statsV1({teamId:string(v.teamId,'teamId'),siteId:string(v.siteId,'siteId'),timezone:string(v.timezone,'timezone')},v.endpoint as StatsV1Endpoint,v.params,v.goals as GoalDefinition[]);})
  .post('/bots/crawls', ({body}) => store.crawls(validateReport(body)))
  .post('/bots', ({body}) => {const v=object(body);return store.bots(validateReport(body),v.search as string || '',Number(v.offset||0),v.limit === undefined ? 25 : v.limit as number,v.category === undefined ? undefined : v.category as BotCategory);})
  .post('/overview', ({ body }) => store.overview(validateReport(body)))
  .post('/overview-card', ({ body }) => store.overviewCard(validateReport(body)))
  .post('/overview-totals', ({ body }) => store.overviewTotals(validateReport(body)))
  .post('/current-visitors', ({ body }) => store.currentVisitors(validateReport(body)))
  .post('/breakdown', ({ body }) => { const input=object(body); return store.breakdown(validateReport(body),validDimension(input.dimension), Number(input.limit || 9),input.search as string||'', Number(input.offset||0), {sort:input.sort,direction:input.direction}); })
  .post('/goals', ({body})=>store.goals(validateReport(body),object(body).goals as GoalDefinition[]))
  .post('/properties', ({body}) => store.properties(validateReport(body)))
  .post('/web-vitals', ({body}) => store.webVitals(validateReport(body)))
  .post('/web-vitals/breakdown', ({body}) => store.webVitalsBreakdown(validateReport(body),object(object(body).options)))
  .post('/errors', ({body}) => store.errors(validateReport(body),object(object(body).options)))
  .post('/errors/issue', ({body}) => store.errorIssue(validateReport(body),object(body).fingerprint))
  .post('/funnel', ({body}) => store.funnel(validateReport(body),object(body).definition))
  .post('/explore', ({body}) => store.explore(validateReport(body),object(body).journey))
  .post('/details', ({body})=>store.details(validateReport(body),object(body).options as Parameters<AnalyticsStore['details']>[1]))
  .post('/session-timeline', ({body})=>store.sessionTimeline(validateReport(body),string(object(body).sessionId,'sessionId',200)))
  .post('/summary', ({ body }) => store.summary(validateReport(body)))
  .post('/summaries', ({ body }) => {
    const v = object(body);
    if (!Array.isArray(v.siteIds)) throw new HttpError(400, 'siteIds must be an array');
    return store.batchSummaries(
      string(v.teamId, 'teamId', 200),
      v.siteIds as string[],
      v.end === undefined ? Date.now() : Number(v.end),
    );
  })
  .post('/team-rollup', ({ body }) => {
    const v = object(body);
    if (!Array.isArray(v.siteIds)) throw new HttpError(400, 'siteIds must be an array');
    if (v.includeImported !== undefined && typeof v.includeImported !== 'boolean') {
      throw new HttpError(400, 'Invalid includeImported');
    }
    if (typeof v.interval !== 'string') throw new HttpError(400, 'Invalid interval');
    return store.teamRollup({
      teamId: string(v.teamId, 'teamId', 200),
      siteIds: v.siteIds as string[],
      start: Number(v.start),
      end: Number(v.end),
      interval: v.interval as 'minute' | 'hour' | 'day' | 'month',
      timezone: string(v.timezone ?? 'UTC', 'timezone', 100),
      includeImported: v.includeImported !== false,
    });
  })
  .post('/ce-imports/configuration',({body})=>{const s=importScope(body);return store.ceConfiguration(s.teamId,s.siteId,s.id);})
  .post('/ce-imports/list',({body})=>{const s=importScope(body);return store.listCeImports(s.teamId,s.siteId);})
  .post('/ce-imports/preview',({body})=>{const s=importScope(body);return store.previewCeImport(s.teamId,s.siteId,s.id);})
  .post('/ce-imports/publish',({body})=>{const s=importScope(body);return store.publishCeImport(s.teamId,s.siteId,s.id);})
  .post('/ce-imports/revoke',({body})=>{const s=importScope(body);return store.revokeCeImport(s.teamId,s.siteId,s.id);})
  .post('/imports/check',({body})=>{const s=importScope(body);return store.checkImportCoverage(s.teamId,s.siteId,object(body) as Parameters<AnalyticsStore['checkImportCoverage']>[2]);})
  .post('/imports/list',({body})=>{const s=importScope(body);return store.listImports(s.teamId,s.siteId);})
  .post('/imports/preview',({body})=>{const s=importScope(body);return store.previewImport(s.teamId,s.siteId,s.id,importPolicy(body));})
  .post('/imports/publish',({body})=>{const s=importScope(body);return store.publishImport(s.teamId,s.siteId,s.id,importPolicy(body));})
  .post('/imports/revoke',({body})=>{const s=importScope(body);return store.revokeImport(s.teamId,s.siteId,s.id);})
  .post('/imports/report',({body})=>{const s=importScope(body);return store.importedReport(s.teamId,s.siteId,object(body) as Parameters<AnalyticsStore['importedReport']>[2]);})
;

    },
    async fetch(request: Request) {
      if (new URL(request.url).pathname === '/migration') return migrationMode
        ? migrationRequest(request,store,cfg.internalSecret,migrationSecret)
        : new Response('Not found',{status:404});
      // A client that disconnects or times out removes its queued report, or interrupts it.
      const timing = { waitMs: 0, execMs: 0 };
      const running = new AbortController(), cancel = () => running.abort();
      if (reportsStopped || request.signal.aborted) cancel();
      request.signal.addEventListener('abort', cancel, { once: true });
      reports.add(running);
      let response: Response;
      try { response = await store.withSignal(running.signal, () => app.handle(request), timing); }
      finally { reports.delete(running); request.signal.removeEventListener('abort', cancel); }
      if (timing.execMs > 0 || timing.waitMs > 0) {
        const headers = new Headers(response.headers);
        headers.append(
          'server-timing',
          `duckdb-wait;dur=${timing.waitMs.toFixed(1)}, duckdb;dur=${timing.execMs.toFixed(1)}`,
        );
        return new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers,
        });
      }
      return response;
    },
    /**
     * Consumers may be abandoned once `signal` fires: a batch is acknowledged only after its DuckDB
     * transaction, and a redelivered one is recognized by its ID. The store still finishes the
     * transactions it accepted, refuses new ones, and closes before this resolves.
     */
    async close(signal?: AbortSignal) {
      reportsStopped = true;
      for (const running of reports) running.abort();
      const outcome = await settleOrAbort(stopConsumers(), () => {
        for (const client of [importer, bots, humanQueue, consumer]) client?.abort();
      }, signal);
      if (outcome !== 'settled') console.error(`Evumi analytics shutdown abandoned its queue connections reason=${outcome === 'aborted' ? 'queue-close-timeout' : 'queue-close-failed'}`);
      if (store && !closed) { await store.close(); closed = true; }
    },
  };
}
