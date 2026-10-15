import { HttpError } from "@evumi/shared";
import type { ServerConfig } from "../types";
export type AnalyticsClient = ReturnType<typeof createAnalyticsClient>;
export function createAnalyticsClient(cfg: ServerConfig) {
  async function analytics(path: string, payload?: unknown) {
    let response: Response;
    try {
      response = await fetch(`${cfg.analyticsUrl}${path}`, {
        method: payload ? "POST" : "GET",
        headers: {
          authorization: `Bearer ${cfg.internalSecret}`,
          "content-type": "application/json",
        },
        body: payload ? JSON.stringify(payload) : undefined,
        signal: AbortSignal.timeout(20000),
      });
    } catch {
      throw new HttpError(503, "Analytics service is unavailable");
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
