/** The origin must authenticate ORIGIN_SECRET and trust only this gateway's client-IP header. */
interface Environment {
  ORIGIN_URL: string;
  ORIGIN_SECRET: string;
}
interface Context {
  waitUntil(task: Promise<unknown>): void;
}
const MAX_EVENT_BYTES = 64_000; // Matches the collector.
const cors = { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" };

async function eventBody(request: Request): Promise<Uint8Array> {
  if (Number(request.headers.get("content-length")) > MAX_EVENT_BYTES) throw 413;
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array();
  let size = 0;
  const chunks: Uint8Array[] = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_EVENT_BYTES) {
        void reader.cancel().catch(() => {});
        throw 413;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
  return body;
}

export default {
  fetch(request: Request, env: Environment, ctx: Context): Promise<Response> {
    const incoming = new URL(request.url);
    const upstream = new URL(env.ORIGIN_URL);
    upstream.pathname = incoming.pathname;
    upstream.search = incoming.search;
    const headers = new Headers(request.headers);
    for (const name of ["host", "x-forwarded-for", "forwarded", "x-real-ip", "x-plausible-ip", "b-forwarded-for"]) headers.delete(name);
    headers.set("x-evumi-gateway", env.ORIGIN_SECRET);
    headers.set("x-evumi-client-ip", request.headers.get("cf-connecting-ip") || "");
    // Visitor location from Cloudflare (no managed transform needed). The origin gateway turns
    // these into the cf-* headers GEO_HEADERS=cloudflare reads, only for authenticated requests.
    const cf = (request as Request & { cf?: Record<string, unknown> }).cf || {};
    // Region and city names are percent-encoded: a non-ASCII header value is not transmitted as
    // UTF-8 bytes reliably, and the origin gateway decodes exactly this encoding.
    const location: [string, unknown, boolean?][] = [
      ["x-evumi-client-country", cf.country], ["x-evumi-client-region-code", cf.regionCode],
      ["x-evumi-client-region", cf.region, true], ["x-evumi-client-city", cf.city, true],
      ["x-evumi-client-latitude", cf.latitude], ["x-evumi-client-longitude", cf.longitude],
    ];
    for (const [name, value, encoded] of location) {
      headers.delete(name);
      if (typeof value !== "string" || !value) continue;
      if (encoded) { try { headers.set(name, encodeURIComponent(value)); } catch { /* lone surrogate: drop it */ } }
      else if (/^[\x20-\x7e]+$/.test(value)) headers.set(name, value);
    }
    if (request.method !== "POST" || incoming.pathname !== "/api/event") {
      return fetch(new Request(upstream, {
        method: request.method, headers, redirect: "manual",
        body: ["GET", "HEAD"].includes(request.method) ? undefined : request.body,
      }));
    }

    const started = Date.now();
    const rayHeader = request.headers.get("cf-ray");
    const ray = rayHeader && /^[a-zA-Z0-9-]{1,64}$/.test(rayHeader) ? rayHeader : undefined;
    // Cloudflare assigns a different Ray ID to the origin subrequest. Carry an
    // explicit correlation header so the edge and app intake logs can be joined.
    const requestId = ray || crypto.randomUUID();
    headers.set("x-request-id", requestId);
    const log = (phase: string, status?: number, outcome?: string, bytes?: number) => {
      // Never log the request, error object, IP, UA, URL/query, body, or event properties.
      console.log(JSON.stringify({ message: `gateway_intake ${phase}`, event: "gateway_intake", phase, requestId, ray, status, outcome, bytes, ms: Date.now() - started }));
    };
    const delivery = (async () => {
      log("received");
      let body: Uint8Array;
      try { body = await eventBody(request); }
      catch (error) {
        const status = error === 413 ? 413 : 400;
        log("completed", status, status === 413 ? "too_large" : "body_interrupted");
        return new Response(null, { status, headers: cors });
      }
      log("forwarding", undefined, undefined, body.byteLength);
      try {
        // Use the bounded, complete body rather than a stream tied to the departing browser.
        // Still await the origin: never acknowledge an event before Redis accepts it.
        const response = await fetch(new Request(upstream, {
          method: "POST", headers, body: body as BodyInit, redirect: "manual",
          signal: AbortSignal.timeout(25_000),
        }));
        const outcome = response.status === 202
          ? response.headers.get("x-plausible-dropped") === "1" ? "dropped" : "accepted"
          : "origin_response";
        log("completed", response.status, outcome, body.byteLength);
        return response;
      } catch {
        log("completed", 502, "origin_unavailable", body.byteLength);
        return new Response(null, { status: 502, headers: { ...cors, "Retry-After": "1" } });
      }
    })();
    // Cloudflare otherwise cancels unfinished fetches on client disconnect.
    // waitUntil gives this already-received event up to 30s to finish forwarding.
    ctx.waitUntil(delivery.then(() => undefined, () => undefined));
    return delivery;
  },
};
