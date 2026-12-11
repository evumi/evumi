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

const MAX_EVENT_BYTES = 4 * 1024 * 1024;

function parseEventBlock(block: string): AskServerEvent | null {
  const dataLines: string[] = [];
  for (const line of block.split("\n")) {
    if (!line || line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    if (field !== "data") continue;
    const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
    dataLines.push(value);
  }
  const data = dataLines.join("\n");
  if (!data) return null;
  try {
    return JSON.parse(data) as AskServerEvent;
  } catch {
    return null;
  }
}

/**
 * Splits a server-sent event stream into parsed Ask events as chunks arrive.
 * Handles split CRLF sequences across chunks, ignores `: keepalive` comments,
 * bounds the buffer at 4 MiB, and flushes any trailing block on EOF.
 */
export async function* readAskEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<AskServerEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let trailingCR = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      let chunk = decoder.decode(value, { stream: !done });
      if (trailingCR) {
        if (chunk.startsWith("\n")) chunk = chunk.slice(1);
        trailingCR = false;
      }
      if (!done && chunk.endsWith("\r")) {
        trailingCR = true;
        chunk = chunk.slice(0, -1) + "\n";
      }
      buffer += chunk.replace(/\r\n?/g, "\n");
      if (buffer.length > MAX_EVENT_BYTES) {
        throw new Error("Ask stream event exceeded size limit");
      }
      let end: number;
      while ((end = buffer.indexOf("\n\n")) >= 0) {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const parsed = parseEventBlock(block);
        if (parsed) yield parsed;
      }
      if (done) break;
    }
    if (buffer.trim()) {
      const parsed = parseEventBlock(buffer);
      if (parsed) yield parsed;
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
