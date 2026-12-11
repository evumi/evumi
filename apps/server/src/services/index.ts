import { createAuth } from "@evumi/auth/server";
import { createAnalyticsClient } from "./analytics";
import { createAgentClassifier } from "./ua-classifier";
import { GoogleIntegration } from "./google";
import type { ServerOptions } from "../types";
import { NotificationService } from "./notifications";
import { NotificationEngine } from "./notification-engine";
import { createSiteLifecycleService } from "./site-lifecycle";
import { createRetentionService } from "./retention";
import { aiConfigFromEnv } from "@evumi/shared/ai";
import { createAiProvider } from "./ai/provider";
/** The assistant from AI_* settings, or null when none is set; invalid settings throw. */
function aiRuntimeFromEnv() {
  const config = aiConfigFromEnv();
  return config ? { config, provider: createAiProvider(config) } : null;
}
/** Build one set of services per application; importing a module never opens a database or starts a worker. */
export function createServices(options: ServerOptions) {
  const google=options.ga4?.google ?? new GoogleIntegration(options.db,options.config.appUrl);
  const analytics=createAnalyticsClient(options.config);
  const notificationEngine=options.notificationEngine??new NotificationEngine(new NotificationService(options.db),{appUrl:options.config.appUrl,analytics,google,queue:options.queue});
  const lifecycle=createSiteLifecycleService({db:options.db,analytics});
  const retention=createRetentionService({db:options.db,analytics});
  return {
    ...options,
    auth: createAuth(options.db, options.config),
    google,
    analytics,
    lifecycle,
    retention,
    notificationEngine,
    ai: options.ai === undefined ? aiRuntimeFromEnv() : options.ai,
    notifications:notificationEngine.service,
    getPeer: options.getPeer ?? (() => undefined),
    // Lazy: the classifier process starts with the first event that needs it.
    classifier: options.classifier ?? createAgentClassifier(),
  };
}
export type ServerServices = ReturnType<typeof createServices>;
