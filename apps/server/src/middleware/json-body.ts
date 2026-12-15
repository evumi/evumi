import { HttpError } from "@evumi/shared";

export const DEFAULT_MAX_JSON_BYTES = 256 * 1024;

const UNSAFE_FORM_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const utf8Decoder = new TextDecoder("utf-8", { ignoreBOM: true });

async function readBoundedText(
  request: Request,
  maxBytes: number,
  invalidMessage: string,
): Promise<string> {
  const length = request.headers.get("content-length");
  if (length !== null) {
    const parsed = Number(length);
    if (Number.isFinite(parsed) && parsed > maxBytes)
      throw new HttpError(413, "Request body too large");
  }
  const reader = request.body?.getReader();
  if (!reader) throw new HttpError(400, invalidMessage);
  let size = 0;
  const chunks: Uint8Array[] = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new HttpError(413, "Request body too large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (chunks.length === 1) return utf8Decoder.decode(chunks[0]!);
  return Buffer.concat(chunks, size).toString("utf8");
}

export async function readBoundedJson(
  request: Request,
  maxBytes = DEFAULT_MAX_JSON_BYTES,
  invalidMessage = "Invalid request",
) {
  const text = await readBoundedText(request, maxBytes, invalidMessage);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new HttpError(400, invalidMessage);
  }
  // Reject primitive/falsy top-level JSON (null, false, 0, "") cleanly with 400 so
  // Elysia never treats a falsy return as "unhandled" and re-reads the consumed stream.
  if (parsed === null || typeof parsed !== "object") {
    throw new HttpError(400, invalidMessage);
  }
  return parsed;
}

async function readBoundedForm(
  request: Request,
  maxBytes: number,
  invalidMessage: string,
): Promise<Record<string, string>> {
  const text = await readBoundedText(request, maxBytes, invalidMessage);
  const out: Record<string, string> = {};
  for (const [key, value] of new URLSearchParams(text)) {
    if (UNSAFE_FORM_KEYS.has(key)) continue;
    out[key] = value;
  }
  return out;
}

export function createJsonBodyParser(options?: {
  maxBytes?: number;
  invalidMessage?: string;
  allowFormUrlEncoded?: boolean;
}) {
  const maxBytes = options?.maxBytes ?? DEFAULT_MAX_JSON_BYTES;
  const invalidMessage = options?.invalidMessage ?? "Invalid request";
  const allowFormUrlEncoded = options?.allowFormUrlEncoded ?? false;
  return async ({
    request,
    contentType,
  }: {
    request: Request;
    contentType?: string;
  }) => {
    const method = request.method.toUpperCase();
    const rawContentType = contentType || request.headers.get("content-type") || "";
    const normalized = rawContentType.split(";")[0]!.trim().toLowerCase();
    const contentLength = request.headers.get("content-length");
    const hasTransferEncoding = request.headers.has("transfer-encoding");
    const emptyBody =
      !request.body ||
      (contentLength !== null && Number(contentLength) === 0 && !hasTransferEncoding);

    if ((method === "GET" || method === "HEAD" || method === "OPTIONS") && emptyBody) {
      return undefined;
    }
    if (method === "DELETE" && emptyBody && (!normalized || normalized === "application/json")) {
      return undefined;
    }
    if (normalized === "application/json") {
      return readBoundedJson(request, maxBytes, invalidMessage);
    }
    if (allowFormUrlEncoded && normalized === "application/x-www-form-urlencoded") {
      if (emptyBody) return {};
      return readBoundedForm(request, maxBytes, invalidMessage);
    }
    if (!normalized && emptyBody) {
      return {};
    }
    // Reject unsupported content-types immediately without touching request.body, so
    // Elysia never falls through to unbounded built-in text/form/multipart parsers.
    throw new HttpError(415, "Unsupported Media Type");
  };
}

/** Used only on JSON routes. Raw auth, event and file-upload streams opt out. */
export const parseJsonBody = createJsonBodyParser({
  maxBytes: DEFAULT_MAX_JSON_BYTES,
  invalidMessage: "Invalid request",
});
