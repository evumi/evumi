import { Elysia } from "elysia";
import { HttpError } from "@evumi/shared";
import { eventHeaders } from "../constants";
import { createIngestService, type IngestDependencies } from "../services/ingest";

/** Correlation IDs from nginx/Cloudflare; anything else is dropped rather than logged. */
export const correlation = (value: string | null) => (value && /^[A-Za-z0-9-]{1,64}$/.test(value) ? value : undefined);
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
const RESERVED_EVENT_PREFIXES = ["/api", "/health", "/_evumi", "/.well-known", "/js", "/sdk"];

/** Validate optional CUSTOM_EVENT_PATH (e.g. "/e" -> accepts events at "/e" in addition to "/api/event"). */
export function parseCustomEventPath(raw: string | undefined): string | null {
  if (raw === undefined || !raw.trim()) return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith("/"))
    throw new Error('CUSTOM_EVENT_PATH must start with "/"');
  const normalized = trimmed.replace(/\/+$/, "");
  if (!normalized || normalized === "/")
    throw new Error('CUSTOM_EVENT_PATH must be a non-root path starting with "/"');
  if (!/^\/[A-Za-z0-9._~/-]+$/.test(normalized) || normalized.includes("//"))
    throw new Error("CUSTOM_EVENT_PATH contains invalid path characters");
  const segments = normalized.slice(1).split("/");
  if (segments.some((s) => s === "." || s === ".."))
    throw new Error("CUSTOM_EVENT_PATH cannot contain dot path segments");
  for (const reserved of RESERVED_EVENT_PREFIXES) {
    if (normalized === reserved || normalized.startsWith(`${reserved}/`))
      throw new Error(`CUSTOM_EVENT_PATH cannot shadow ${reserved}`);
  }
  return normalized;
}

function validEventPreflight(request: Request): boolean {
  const method = request.headers.get("access-control-request-method");
  if (method && !["POST", "OPTIONS"].includes(method)) return false;
  const requested = request.headers.get("access-control-request-headers");
  return (
    !requested ||
    requested
      .split(",")
      .every((header) => header.trim().toLowerCase() === "content-type")
  );
}

export function ingestModule(
  services: IngestDependencies,
  options?: { customEventPath?: string },
) {
  const customPath = parseCustomEventPath(
    options?.customEventPath !== undefined
      ? options.customEventPath
      : process.env.CUSTOM_EVENT_PATH,
  );
  const receive = createIngestService(services);
  const handlePost = async (request: Request) => {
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
  };
  const app = new Elysia({ name: "evumi-ingest", prefix: "/event", aot: false });
  if (customPath) {
    // Mounted inside apiModule (/api prefix): register root-level alias via a global onRequest hook
    // so CUSTOM_EVENT_PATH (e.g. "/e") accepts events without consuming body streams elsewhere.
    const alias = new Elysia({ name: "evumi-ingest-alias", aot: false })
      .onRequest(async ({ request }) => {
        const pathname = new URL(request.url).pathname;
        if (pathname !== customPath && pathname !== `${customPath}/`) return;
        if (request.method === "OPTIONS") {
          if (!validEventPreflight(request))
            return new Response("Unsupported event preflight", { status: 403 });
          return new Response(null, { status: 204, headers: eventHeaders });
        }
        if (request.method === "POST") {
          try {
            return await handlePost(request);
          } catch (error) {
            const status = error instanceof HttpError ? error.status : 500;
            return Response.json(
              {
                error:
                  error instanceof HttpError
                    ? error.message
                    : "Request could not be completed",
              },
              {
                status,
                headers: {
                  ...eventHeaders,
                  ...(status === 503 ? { "retry-after": "1" } : {}),
                },
              },
            );
          }
        }
      })
      .as("global");
    app.use(alias);
  }
  return app
    .options(
      "",
      () => new Response(null, { status: 204, headers: eventHeaders }),
    )
    .post(
      "",
      ({ request }) => handlePost(request),
      { parse: () => ({}) },
    );
}
