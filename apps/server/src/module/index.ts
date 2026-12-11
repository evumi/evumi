import { apiSpecification } from "@evumi/shared";
import packageInfo from "../../../../package.json";
import { Elysia } from "elysia";
import { API_PREFIX } from "../constants";
import type { ServerServices } from "../services";
import { authModule } from "./auth";
import { ingestModule } from "./ingest";
import { paymentsModule } from "./payments";
import { localIngestSource } from "../services/ingest";
import { adminModule } from "./admin";
import { accountModule } from "./account";
import { visibilityModule } from "./visibility";
import { apiKeysModule } from "./api-keys";
import { reportsModule } from "./reports";
import { sdkModule } from "./sdk";
import { sdkGrantsModule } from "./sdk-grants";
import { funnelsModule } from "./funnels";
import { goalsModule } from "./goals";
import { segmentsModule } from "./segments";
import { annotationsModule } from "./annotations";
import { settingsModule } from "./settings";
import { googleModule } from "./google";
import { importsModule } from "./imports";
import { ceImportsModule } from "./ce-imports";
import { statsModule } from "./stats";
import { sitesApiModule } from "./sites-api";
import { crawlsModule } from "./crawls";
import { notificationsModule } from "./notifications";
import { lifecycleModule } from "./lifecycle";
import { retentionModule } from "./retention";
import { shareLinksModule } from "./share-links";
import { rollupModule } from "./rollup";
import { boardsModule } from "./boards";
import { askModule } from "./ask";
export function apiModule(services: ServerServices) {
  return new Elysia({ name: "evumi-api", prefix: API_PREFIX, aot: false })
    .get("/openapi.json", () => apiSpecification(packageInfo.version))
    .use(authModule(services))
    .use(ingestModule({ ...services, source: localIngestSource(services.db) }))
    .use(paymentsModule(services))
    .use(accountModule(services))
    .use(notificationsModule(services))
    .use(adminModule(services))
    .use(visibilityModule(services))
    .use(apiKeysModule(services))
    .use(reportsModule(services))
    .use(retentionModule(services))
    .use(lifecycleModule(services))
    .use(shareLinksModule(services))
    .use(rollupModule(services))
    .use(boardsModule(services))
    .use(askModule(services))
    .use(sdkModule(services))
    .use(sdkGrantsModule(services))
    .use(funnelsModule(services))
    .use(goalsModule(services))
    .use(segmentsModule(services))
    .use(annotationsModule(services))
    .use(settingsModule(services))
    .use(googleModule(services))
    .use(importsModule(services))
    .use(ceImportsModule(services))
    .use(statsModule(services))
    .use(crawlsModule(services))
    .use(
      sitesApiModule(
        services.db,
        services.config.authSecret,
        (site) =>
          services.analytics("/properties", {
            siteId: site.id,
            teamId: site.teamId,
            timezone: site.timezone,
            start: 0,
            end: Date.now(),
          }) as Promise<string[]>,
        async (site) => {
          await services.lifecycle.deleteSiteByApi(site.id, site.teamId);
          return { deleted: true };
        },
        services.config.appUrl,
      ),
    );
}
