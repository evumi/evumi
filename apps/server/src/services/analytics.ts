import { HttpError } from "@evumi/shared";
import type { ServerConfig } from "../types";
export type AnalyticsClient = ReturnType<typeof createAnalyticsClient>;
const readRoutes = new Set([
  '/stats/query', '/stats/v1', '/bots', '/overview', '/breakdown',
  '/goals', '/properties', '/funnel', '/explore', '/details', '/session-timeline', '/summary',
]);
type Transport = { fetch: (input: string | URL | Request, init?: RequestInit) => Promise<Response>; now: () => number; sleep: (ms: number) => Promise<void> };
export function createAnalyticsClient(cfg: ServerConfig, transport: Transport = {
  fetch, now: Date.now, sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
}) {
  let waiting = 0;
  async function analytics(path: string, payload?: unknown) {
    let response: Response | undefined;
    const body = payload ? JSON.stringify(payload) : undefined;
    const deadline = transport.now() + 20000;
    let registered = false;
    try {
      for (let attempt = 0; !response; attempt++) {
        const remaining = deadline - transport.now();
        if (remaining <= 0) throw new Error('Analytics deadline exceeded');
        try {
          response = await transport.fetch(`${cfg.analyticsUrl}${path}`, {
            method: payload ? "POST" : "GET",
            headers: {
              authorization: `Bearer ${cfg.internalSecret}`,
              "content-type": "application/json",
            },
            body,
            signal: AbortSignal.timeout(remaining),
          });
        } catch (error) {
          // Only replay read queries after connection loss during writer handover.
          // Never replay mutations or extend a query's existing 20-second deadline.
          const code = (error as {code?: string}).code;
          if (!readRoutes.has(path) || !['ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'ConnectionRefused', 'ConnectionClosed'].includes(code || '') || deadline - transport.now() <= 0) throw error;
          if (!registered) {
            if (waiting >= 64) throw error;
            waiting++; registered = true;
          }
          await transport.sleep(Math.min(250 * 2 ** Math.min(attempt, 2), deadline - transport.now()));
        }
      }
    } catch {
      throw new HttpError(503, "Analytics service is unavailable");
    } finally {
      if (registered) waiting--;
    }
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
    return response.json();
  }

  return analytics;
}
