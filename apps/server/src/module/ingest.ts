import { Elysia } from "elysia";
import { HttpError } from "@evumi/shared";
import { eventHeaders } from "../constants";
import { createIngestService } from "../services/ingest";
import type { ServerServices } from "../services";

/** Correlation IDs from nginx/Cloudflare; anything else is dropped rather than logged. */
const correlation = (value: string | null) => (value && /^[A-Za-z0-9-]{1,64}$/.test(value) ? value : undefined);
/**
 * One line per intake request so an operator can tell application rejection, intentional drop
 * (and why), enqueue and the receipt IDs to look up after persistence. Never logs IP addresses,
 * User-Agents, URLs, referrers or properties. Disable with INTAKE_DIAGNOSTICS=false.
 */
export function intakeLog(request: Request, started: number, entry: { status: number; outcome: string; name?: string; receipts?: string[] }) {
  if (process.env.INTAKE_DIAGNOSTICS === "false") return;
  console.log(JSON.stringify({
    event: "intake",
    requestId: correlation(request.headers.get("x-request-id")),
    ray: correlation(request.headers.get("cf-ray")),
    status: entry.status,
    outcome: entry.outcome,
    name: entry.name && entry.name.length <= 120 ? entry.name : undefined,
    receipts: entry.receipts?.length ? entry.receipts : undefined,
    ms: Math.round(performance.now() - started),
  }));
}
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
        const started = performance.now();
        let result: Awaited<ReturnType<typeof receive>>;
        try {
          result = await receive(request);
        } catch (error) {
          const status = error instanceof HttpError ? error.status : 500;
          intakeLog(request, started, { status, outcome: status === 503 ? "busy" : status === 413 ? "too_large" : status < 500 ? "invalid" : "error" });
          throw error;
        }
        intakeLog(request, started, { status: 202, outcome: result.outcome, name: result.name, receipts: result.receipts });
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
