import { HttpError } from "@evumi/shared";
import { isTransientConnectionError } from "@evumi/shared/http-server";
import type { ServerConfig } from "../types";
export type AnalyticsClient = ReturnType<typeof createAnalyticsClient>;
export type AnalyticsTiming = { analyticsMs: number; upstreamServerTiming: string | null };
const INTERNAL_TIMING_RE = /\bduckdb(?:-wait)?;dur=\d+(?:\.\d+)?/g;
export function formatServerTiming(timing: AnalyticsTiming): string {
  const parts = [`analytics;dur=${timing.analyticsMs.toFixed(1)}`];
  if (timing.upstreamServerTiming) {
    const allowed = timing.upstreamServerTiming.match(INTERNAL_TIMING_RE);
    if (allowed?.length) parts.push(...allowed);
  }
  return parts.join(", ");
}
export function attachServerTiming(
  headers: Record<string, string | number | undefined>,
  timing: AnalyticsTiming,
) {
  const value = formatServerTiming(timing);
  const existing = headers["server-timing"];
  headers["server-timing"] = existing ? `${existing}, ${value}` : value;
}
const readRoutes = new Set([
  '/stats/query', '/stats/v1', '/bots', '/bots/crawls', '/overview', '/overview-card', '/overview-totals', '/current-visitors', '/breakdown',
  '/goals', '/properties', '/web-vitals', '/web-vitals/breakdown', '/errors', '/errors/issue', '/funnel', '/explore', '/details',
  '/session-timeline', '/summary', '/summaries', '/team-rollup', '/retention', '/lifecycle/cold-stats',
  '/lifecycle/export-plausible', '/lifecycle/export-events', '/lifecycle/export-breakdown',
  '/imports/check', '/imports/list', '/imports/report', '/ce-imports/configuration', '/ce-imports/list',
]);
type Transport = { fetch: (input: string | URL | Request, init?: RequestInit) => Promise<Response>; now: () => number; sleep: (ms: number) => Promise<void> };
export function createAnalyticsClient(cfg: ServerConfig, transport: Transport = {
  fetch, now: Date.now, sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
}) {
  let waiting = 0;
  async function analytics(path: string, payload?: unknown, options: { signal?: AbortSignal; maxBytes?: number; onTiming?: (timing: AnalyticsTiming) => void } = {}) {
    if (options.signal?.aborted) throw new HttpError(408, "Query cancelled");
    let response: Response | undefined;
    const body = payload ? JSON.stringify(payload) : undefined;
    const startedAt = performance.now();
    const deadline = transport.now() + 20000;
    let registered = false;
    const isRead = readRoutes.has(path);
    try {
      for (let attempt = 0; !response; attempt++) {
        if (options.signal?.aborted) throw new HttpError(408, "Query cancelled");
        const remaining = deadline - transport.now();
        if (remaining <= 0) throw new Error('Analytics deadline exceeded');
        try {
          response = await transport.fetch(`${cfg.analyticsUrl}${path}`, {
            method: payload ? "POST" : "GET",
            headers: {
              authorization: `Bearer ${cfg.internalSecret}`,
              "content-type": "application/json",
              // Mutations and unretried probes never reuse pooled keep-alive sockets that an upstream
              // may close concurrently in flight.
              ...(isRead ? {} : { connection: "close" }),
            },
            ...(isRead ? {} : { keepalive: false }),
            body,
            signal: options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(remaining)]) : AbortSignal.timeout(remaining),
          });
        } catch (error) {
          // Only replay read queries after connection loss during writer handover.
          // Never replay mutations or extend a query's existing 20-second deadline.
          if (options.signal?.aborted) throw error;
          if (!isRead || !isTransientConnectionError(error) || deadline - transport.now() <= 0) throw error;
          if (!registered) {
            if (waiting >= 64) throw error;
            waiting++; registered = true;
          }
          await transport.sleep(Math.min(250 * 2 ** Math.min(attempt, 2), deadline - transport.now()));
        }
      }
    } catch {
      if (options.signal?.aborted) throw new HttpError(408, "Query cancelled");
      throw new HttpError(503, "Analytics service is unavailable");
    } finally {
      if (registered) waiting--;
    }
    try {
      if (!response.ok) {
        const error = (await response.json().catch(() => ({}))) as {
          error?: string;
        };
        const exposed = [400, 404, 409, 413, 422].includes(response.status);
        throw new HttpError(
          exposed ? response.status : 503,
          exposed
            ? error.error || "Invalid analytics query"
            : "Analytics query could not be completed",
        );
      }
      if (!options.maxBytes) {
        const result = await response.json();
        options.onTiming?.({
          analyticsMs: Math.max(0, performance.now() - startedAt),
          upstreamServerTiming: response.headers?.get?.("server-timing") ?? null,
        });
        return result;
      }
      const reader = response.body?.getReader();
      if (!reader) throw new HttpError(503, "Analytics response is empty");
      let size = 0;
      const chunks: Uint8Array[] = [];
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > options.maxBytes) { await reader.cancel(); throw new HttpError(413, "Analytics response exceeds the budget; request fewer rows or dimensions"); }
        chunks.push(value);
      }
      const result = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      options.onTiming?.({
        analyticsMs: Math.max(0, performance.now() - startedAt),
        upstreamServerTiming: response.headers?.get?.("server-timing") ?? null,
      });
      return result;
    } catch (error) {
      if (options.signal?.aborted) throw new HttpError(408, "Query cancelled");
      if (error instanceof HttpError) throw error;
      throw new HttpError(503, "Analytics query could not be completed");
    }
  }

  return analytics;
}
