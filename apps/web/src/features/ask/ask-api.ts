import { ApiError, apiErrorMessage, readJson } from "../../lib/api";
import type { AskServerEvent } from "./ask-state";

/** GET /api/sites/:id/ask. */
export type AskStatus = { configured: boolean; provider?: string; model?: string; teamEnabled: boolean; teamId: string; canManage: boolean };
/** GET/PUT /api/teams/:teamId/ai. */
export type TeamAi = { configured: boolean; provider?: string; model?: string; enabled: boolean; canManage: boolean };

export type AskRequest = {
  messages: { role: "user" | "assistant"; content: string }[];
  context: { start: number; end: number; label?: string; filters?: unknown[] };
};

/** Splits a server-sent event stream into parsed Ask events as chunks arrive. */
export async function* readAskEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<AskServerEvent> {
  const reader = body.getReader(), decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      buffer += decoder.decode(value, { stream: !done }).replace(/\r\n?/g, "\n");
      let end: number;
      while ((end = buffer.indexOf("\n\n")) >= 0) {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const data = block.split("\n").filter(line => line.startsWith("data:")).map(line => line.slice(5).replace(/^ /, "")).join("\n");
        if (!data) continue;
        try { yield JSON.parse(data) as AskServerEvent; } catch { /* a malformed event is skipped */ }
      }
      if (done) break;
    }
  } finally {
    reader.cancel().catch(() => {});
  }
}

/** Asks one question and reports events as they stream. Throws ApiError for a refusal before the stream starts. */
export async function streamAsk(siteId: string, request: AskRequest, signal: AbortSignal, onEvent: (event: AskServerEvent) => void) {
  const response = await fetch(`/api/sites/${encodeURIComponent(siteId)}/ask`, {
    method: "POST", credentials: "same-origin", signal,
    headers: { "content-type": "application/json", accept: "text/event-stream" },
    body: JSON.stringify(request),
  });
  if (!response.ok || !response.body) {
    const data = await readJson(response);
    const code = data && typeof data === "object" && typeof (data as { code?: unknown }).code === "string" ? (data as { code: string }).code : undefined;
    throw new ApiError(response.status, apiErrorMessage(response.status, data), code);
  }
  for await (const event of readAskEvents(response.body)) onEvent(event);
}
