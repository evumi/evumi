import type { config } from "@evumi/shared";
import type { ControlDatabase } from "@evumi/db";
import type { IngestQueue, BotQueue } from "@evumi/queue";
import type { ImportService } from "./services/imports";
import type { Ga4Imports } from "./services/ga4";
import type { CeImportService } from "./services/ce-imports";
export type ServerConfig = ReturnType<typeof config>;
export type ServerOptions = {
  config: ServerConfig;
  db: ControlDatabase;
  queue: IngestQueue;
  bots?: Pick<BotQueue, "enqueue">;
  getPeer?: (request: Request) => string | undefined;
  imports?: ImportService;
  ga4?: Ga4Imports;
  ceImports?: CeImportService;
};
