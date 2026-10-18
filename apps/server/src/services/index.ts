import { createAuth } from "@evumi/auth/server";
import { createAnalyticsClient } from "./analytics";
import { createAgentClassifier } from "./ua-classifier";
import { GoogleIntegration } from "./google";
import type { ServerOptions } from "../types";
/** Build one set of services per application; importing a module never opens a database or starts a worker. */
export function createServices(options: ServerOptions) {
  return {
    ...options,
    auth: createAuth(options.db, options.config),
    google:
      options.ga4?.google ??
      new GoogleIntegration(options.db, options.config.appUrl),
    analytics: createAnalyticsClient(options.config),
    getPeer: options.getPeer ?? (() => undefined),
    // Lazy: the classifier process starts with the first event that needs it.
    classifier: options.classifier ?? createAgentClassifier(),
  };
}
export type ServerServices = ReturnType<typeof createServices>;
