import { Elysia } from "elysia";
import { eventHeaders } from "../constants";
import { createIngestService } from "../services/ingest";
import type { ServerServices } from "../services";
export function ingestModule(services: ServerServices) {
  const receive = createIngestService(services);
  return new Elysia({ name: "evumi-ingest", prefix: "/event", aot: false })
    .options(
      "",
      () => new Response(null, { status: 204, headers: eventHeaders }),
    )
    .post(
      "",
      async ({ request }) => {
        const result = await receive(request);
        return new Response(null, {
          status: 202,
          headers: {
            ...eventHeaders,
            ...(result.dropped ? { "x-plausible-dropped": "1" } : {}),
          },
        });
      },
      { parse: () => ({}) },
    );
}
