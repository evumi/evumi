import type { config } from "@evumi/shared";
import type { ControlDatabase } from "@evumi/db";
import type { IngestQueue, BotQueue } from "@evumi/queue";
import type { ImportService } from "./services/imports";
import type { Ga4Imports } from "./services/ga4";
import type { CeImportService } from "./services/ce-imports";
import type { AgentClassifier } from "./services/ua-classifier";
import type { NotificationEngine } from "./services/notification-engine";
import type { AskRuntime } from "./services/ai/ask";
export type ServerConfig = ReturnType<typeof config>;
export type ServerOptions = {
  config: ServerConfig;
  db: ControlDatabase;
  queue: IngestQueue;
  bots?: Pick<BotQueue, "enqueue">;
  getPeer?: (request: Request) => string | undefined;
  classifier?: AgentClassifier;
  imports?: ImportService;
  ga4?: Ga4Imports;
  ceImports?: CeImportService;
  notificationEngine?: NotificationEngine;
  /** The in-app AI assistant; undefined reads AI_* from the environment, null turns it off. */
  ai?: AskRuntime | null;
};
