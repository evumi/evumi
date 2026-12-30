import { ControlDatabase } from "@evumi/db";
import { RuntimeCleanupError, openStage } from '@evumi/shared/runtime-cleanup';
import { settleOrAbort } from '@evumi/shared/shutdown';
import { IngestQueue, ImportQueue, Ga4Queue, BotQueue, NotificationQueue } from "@evumi/queue";
import { CeImportService } from "./services/ce-imports";
import { ImportService } from "./services/imports";
import { GoogleIntegration } from "./services/google";
import { Ga4Imports } from "./services/ga4";
import { createAnalyticsClient } from "./services/analytics";
import { createAgentClassifier } from "./services/ua-classifier";
import type { ServerConfig } from "./types";
import { NotificationService } from "./services/notifications";
import { NotificationEngine } from "./services/notification-engine";
import { createSiteLifecycleService } from "./services/site-lifecycle";
import { HostEnrollment } from "./services/host-enrollment";
import { identityKey } from "./services/instance-identity";
import { objectStoreFromEnv } from "@evumi/shared/object-store";
import { remoteSpool } from "@evumi/imports/remote-spool";
import type { ImportSpoolHooks } from "@evumi/queue";
import { aiConfigFromEnv } from "@evumi/shared/ai";
import { RedisAskLimiter } from "./services/ai/limits";
import { createAiProvider } from "./services/ai/provider";
/** Owns process resources. Route factories remain side-effect free and testable. */
export async function createRuntime(config: ServerConfig) {
  const allocated: { close(): void | Promise<void> }[] = [];
  const own = <T extends { close(): void | Promise<void> }>(value: T): T => { allocated.push(value); return value; };
  try {
  const db = own(await openStage('storage', () => new ControlDatabase(config.sqlitePath)));
  const enrollment = process.env.BERTH_ENROLL_URL
    ? own(new HostEnrollment(db, config.appUrl, process.env.BERTH_ENROLL_URL, process.env.BERTH_CONFIG_TOKEN ?? "", identityKey()))
    : undefined;
  // With object storage the analytics writer may be on another node, so spools travel through it.
  // Only multi-node mode: a single node keeps its spools on its volume as before.
  const store = process.env.EVUMI_OWNERSHIP === "redis" ? objectStoreFromEnv() : null;
  const spool = store ? remoteSpool(store) : undefined;
  const spoolHooks: ImportSpoolHooks | undefined = spool && {
    beforeAdd: job => spool.upload(config.importsDir, job.id),
    afterRemove: id => spool.remove(id),
  };
  const queue = own(new IngestQueue(config.redisUrl));
  const bots = own(new BotQueue(config.redisUrl));
  const ga4 = new Ga4Imports(
    db,
    new GoogleIntegration(db, config.appUrl),
    own(new Ga4Queue(config.redisUrl)),
    config.importsDir,
  );
  const imports = new ImportService(
    db,
    own(new ImportQueue(config.redisUrl, spoolHooks)),
    config.importsDir,
    ga4,
  );
  const ceImports = new CeImportService(
    db,
    own(new ImportQueue(config.redisUrl, spoolHooks)),
    config.importsDir,
    Number(process.env.CE_IMPORT_SPOOL_BYTES || 8 * 1024 ** 3),
  );
  const analytics = createAnalyticsClient(config);
  const lifecycle = createSiteLifecycleService({ db, analytics });
  const notificationQueue=own(new NotificationQueue(config.redisUrl));
  const notificationEngine=new NotificationEngine(new NotificationService(db),{appUrl:config.appUrl,analytics,google:ga4.google,queue});
  let notificationTimer:ReturnType<typeof setInterval>|undefined;
  let notificationSchedule: Promise<unknown> | undefined;
  let notificationDispatch: Promise<unknown> | undefined;
  let retentionTimer: ReturnType<typeof setInterval> | undefined;
  let retentionSweep: Promise<unknown> | undefined;
  const runRetentionSweep = () => {
    if (!retentionSweep) retentionSweep = lifecycle.runScheduledRetentionSweep().catch(() => {}).finally(() => { retentionSweep = undefined; });
  };
  const dispatchNotifications = () => {
    if (!notificationSchedule) notificationSchedule = notificationEngine.schedule().catch(() => {}).finally(() => { notificationSchedule = undefined; });
    if (!notificationDispatch) notificationDispatch = notificationEngine.dispatch(notificationQueue).catch(() => {}).finally(() => { notificationDispatch = undefined; });
  };
  const classifier = own(createAgentClassifier());
  const aiConfig = aiConfigFromEnv();
  const askLimiter = aiConfig ? own(new RedisAskLimiter(config.redisUrl)) : undefined;
  const ai = aiConfig ? { config: aiConfig, provider: createAiProvider(aiConfig), limiter: askLimiter } : null;
  let timer: ReturnType<typeof setInterval> | undefined;
  let pending: Promise<unknown> | undefined;
  function dispatch() {
    if (pending) return;
    pending = Promise.allSettled([
      imports.dispatch(),
      ga4.dispatch(),
      ceImports.dispatch(),
      ceImports.recover(analytics),
    ]).finally(() => {
      pending = undefined;
    });
  }
  return {
    services: { config, db, queue, bots, ga4, imports, ceImports, classifier, notificationEngine, ai },
    start() {
      if (timer) return;
      enrollment?.start();
      ga4.startWorker(config.redisUrl);
      notificationQueue.start(id=>notificationEngine.deliver(id));
      dispatchNotifications();
      notificationTimer=setInterval(dispatchNotifications,2000);
      dispatch();
      timer = setInterval(dispatch, 2000);
      retentionTimer = setInterval(runRetentionSweep, 3_600_000);
    },
    /**
     * Everything that needs Redis or the network may be abandoned once `signal` fires: the outbox and
     * the queues redeliver it. The database always closes, last, and its failure is the caller's to
     * handle, because only a closed database may be handed to another process.
     */
    async close(signal?: AbortSignal) {
      clearInterval(timer);
      clearInterval(notificationTimer);
      clearInterval(retentionTimer);
      timer = undefined;
      const outcome = await settleOrAbort((async () => {
        await enrollment?.close();
        await pending;
        await Promise.allSettled([notificationSchedule, notificationDispatch, retentionSweep]);
        await notificationQueue.close();
        await ga4.close();
        await imports.close();
        await ceImports.close();
        await bots.close();
        await queue.close();
        await askLimiter?.close();
      })(), () => {
        for (const client of [notificationQueue, ga4, imports, ceImports, bots, queue, askLimiter]) client?.abort();
      }, signal);
      if (outcome !== 'settled') console.error(`Evumi app shutdown abandoned its queue connections reason=${outcome === 'aborted' ? 'queue-close-timeout' : 'queue-close-failed'}`);
      classifier.close();
      db.close();
    },
  };
  } catch (error) {
    // Constructors have not started workers yet. Always close the database even if a
    // queue connection fails to close, so failed startup cannot leave a hidden writer.
    let incomplete = false;
    for (const resource of allocated.reverse()) { try { await resource.close(); } catch { incomplete = true; } }
    if (incomplete) throw new RuntimeCleanupError();
    throw error;
  }
}
