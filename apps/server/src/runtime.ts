import { ControlDatabase } from "@evumi/db";
import { IngestQueue, ImportQueue, Ga4Queue, BotQueue } from "@evumi/queue";
import { CeImportService } from "./services/ce-imports";
import { ImportService } from "./services/imports";
import { GoogleIntegration } from "./services/google";
import { Ga4Imports } from "./services/ga4";
import { createAnalyticsClient } from "./services/analytics";
import { createAgentClassifier } from "./services/ua-classifier";
import type { ServerConfig } from "./types";
/** Owns process resources. Route factories remain side-effect free and testable. */
export function createRuntime(config: ServerConfig) {
  const db = new ControlDatabase(config.sqlitePath);
  const queue = new IngestQueue(config.redisUrl);
  const bots = new BotQueue(config.redisUrl);
  const ga4 = new Ga4Imports(
    db,
    new GoogleIntegration(db, config.appUrl),
    new Ga4Queue(config.redisUrl),
    config.importsDir,
  );
  const imports = new ImportService(
    db,
    new ImportQueue(config.redisUrl),
    config.importsDir,
    ga4,
  );
  const ceImports = new CeImportService(
    db,
    new ImportQueue(config.redisUrl),
    config.importsDir,
    Number(process.env.CE_IMPORT_SPOOL_BYTES || 8 * 1024 ** 3),
  );
  const analytics = createAnalyticsClient(config);
  const classifier = createAgentClassifier();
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
    services: { config, db, queue, bots, ga4, imports, ceImports, classifier },
    start() {
      if (timer) return;
      ga4.startWorker(config.redisUrl);
      dispatch();
      timer = setInterval(dispatch, 2000);
    },
    async close() {
      clearInterval(timer);
      timer = undefined;
      await pending;
      await ga4.close();
      await imports.close();
      await ceImports.close();
      await bots.close();
      await queue.close();
      classifier.close();
      db.close();
    },
  };
}
