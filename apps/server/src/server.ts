import { Elysia } from "elysia";
import { errorHandler } from "./middleware/error-handler";
import { corsPolicy } from "./middleware/cors";
import { apiModule } from "./module";
import { assetsModule } from "./module/assets";
import { healthModule } from "./module/health";
import { wellKnownModule } from "./module/well-known";
import { createServices } from "./services";
import type { ServerOptions } from "./types";
import { mcpModule } from './module/mcp';
import { intakeInternalModule } from './module/intake-internal';
export function createApp(options: ServerOptions) {
  const services = createServices(options);
  return new Elysia({ name: "evumi", aot: false })
    .use(corsPolicy(options.config.appUrl))
    .use(errorHandler())
    .use(healthModule(services))
    .use(wellKnownModule(services))
    .use(assetsModule())
    .use(mcpModule(services))
    .use(intakeInternalModule({ secret: options.config.internalSecret, db: options.db }))
    .use(apiModule(services));
}
