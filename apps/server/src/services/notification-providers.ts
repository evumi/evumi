import { request } from "node:https";
import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { createHash, createHmac } from "node:crypto";
import { renderHonkCard } from "./notification-honk";
import {
  validProviderParameters,
  type NotificationProvider,
  type ProviderParameters,
  type NotificationMessage,
} from "@evumi/shared";

const blocked = new BlockList();
for (const [ip, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const)
  blocked.addSubnet(ip, bits, "ipv4");
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
for (const [ip, bits] of [
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20],
] as const)
  blocked.addSubnet(ip, bits, "ipv6");
export function publicNotificationAddress(ip: string) {
  if (isIP(ip) === 4) return !blocked.check(ip, "ipv4");
  return (
    isIP(ip) === 6 && globalV6.check(ip, "ipv6") && !blocked.check(ip, "ipv6")
  );
}
export type ProviderResponse = {
  status: number;
  body: string;
  retryAfter?: string;
};
export class NotificationTransportError extends Error {
  constructor(
    readonly code: string,
    readonly ambiguous = false,
  ) {
    super(code);
  }
}
export type NotificationTransport = (
  url: string,
  body: string,
  headers: Record<string, string>,
) => Promise<ProviderResponse>;

type NotificationNetwork = {
  resolve?: (host: string) => Promise<{ address: string; family: number }[]>;
  request?: typeof request;
  timeoutMs?: number;
};

/** Connect to a validated literal IP, with the original TLS identity and Host header. */
export function createNotificationTransport(
  network: NotificationNetwork = {},
): NotificationTransport {
  return async (raw, body, headers) => {
    const url = new URL(raw),
      host = url.hostname.replace(/^\[|\]$/g, "");
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.hash ||
      (url.port && url.port !== "443") ||
      host === "localhost" ||
      /\.(local|internal|localhost)$/.test(host)
    )
      throw new NotificationTransportError("destination_blocked");
    if (Buffer.byteLength(body) > 65536)
      throw new NotificationTransportError("payload_too_large");
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const addresses = await Promise.race([
      isIP(host)
        ? Promise.resolve([{ address: host, family: isIP(host) }])
        : (
            network.resolve ??
            ((host) => lookup(host, { all: true, verbatim: true }))
          )(host),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(
          () => reject(new NotificationTransportError("dns_timeout")),
          3000,
        );
      }),
    ])
      .catch(() => {
        throw new NotificationTransportError("dns_unavailable");
      })
      .finally(() => clearTimeout(timeout));
    if (
      !addresses.length ||
      addresses.some((a) => !publicNotificationAddress(a.address))
    )
      throw new NotificationTransportError("destination_blocked");
    const target =
      addresses.find((address) => address.family === 4) ?? addresses[0]!;
    return new Promise((resolve, reject) => {
      let written = false,
        settled = false;
      const fail = (code: string, uncertain = written) => {
        if (settled) return;
        settled = true;
        clearTimeout(deadline);
        reject(new NotificationTransportError(code, uncertain));
      };
      const req = (network.request ?? request)(
        url,
        {
          method: "POST",
          agent: false,
          hostname: target.address,
          family: target.family,
          servername: isIP(host) ? undefined : host,
          headers: {
            ...headers,
            host: url.host,
            "content-type": "application/json",
            "content-length": String(Buffer.byteLength(body)),
          },
        },
        (res) => {
          let size = 0;
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > 65536) {
              fail("response_too_large");
              res.destroy();
              req.destroy();
            } else chunks.push(chunk);
          });
          res.on("end", () => {
            if (settled) return;
            settled = true;
            clearTimeout(deadline);
            resolve({
              status: res.statusCode ?? 0,
              body: Buffer.concat(chunks).toString(),
              retryAfter:
                typeof res.headers["retry-after"] === "string"
                  ? res.headers["retry-after"]
                  : undefined,
            });
          });
          res.on("error", () => fail("response_lost"));
        },
      );
      const deadline = setTimeout(() => {
        fail("delivery_timeout");
        req.destroy();
      }, network.timeoutMs ?? 10000);
      req.on("error", (error: NodeJS.ErrnoException) => {
        // These failures occur before an HTTP request can reach the recipient.
        const beforeSend = [
          "ECONNREFUSED",
          "ENETUNREACH",
          "EHOSTUNREACH",
          "ENOTFOUND",
          "ERR_TLS_CERT_ALTNAME_INVALID",
          "CERT_HAS_EXPIRED",
          "DEPTH_ZERO_SELF_SIGNED_CERT",
          "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
          "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
        ].includes(error.code ?? "");
        fail("network_error", !beforeSend && written);
      });
      // Bun's ClientRequest socket does not emit Node's secureConnect event.
      // A literal, prevalidated destination prevents DNS rebinding; HTTPS still
      // verifies the original hostname before transmitting credentials or a body.
      // Once dispatched, treat an unproven outcome as uncertain rather than retry.
      written = true;
      req.end(body);
    });
  };
}
export const safeNotificationPost = createNotificationTransport();

export type ProviderOutcome = {
  status: "accepted" | "failed" | "retrying" | "ambiguous";
  code?: string;
  retryAfterMs?: number;
  receipt?: {
    provider: NotificationProvider;
    acceptedAt: number;
    messageId?: string;
  };
};
export function webhookHeaders(
  secret: string,
  id: string,
  timestamp: string,
  body: string,
) {
  return {
    "webhook-id": id,
    "webhook-timestamp": timestamp,
    "webhook-signature":
      "v1," +
      createHmac("sha256", Buffer.from(secret.slice(6), "base64"))
        .update(`${id}.${timestamp}.${body}`)
        .digest("base64"),
  };
}
export async function sendNotification(
  provider: NotificationProvider,
  parameters: ProviderParameters,
  message: NotificationMessage,
  id: string,
  transport: NotificationTransport = safeNotificationPost,
  now = Date.now(),
): Promise<ProviderOutcome> {
  const p = validProviderParameters(provider, parameters),
    timestamp = String(Math.floor(now / 1000));
  let url: string,
    payload: unknown,
    headers: Record<string, string> = {};
  const text = [message.title, message.text, message.reportUrl].join("\n");
  if (provider === "telegram") {
    url = `${new URL(String(p.serverUrl)).origin}/bot${p.token}/sendMessage`;
    payload = {
      chat_id: p.chatId,
      text: text.slice(0, 4000),
      ...(p.threadId ? { message_thread_id: p.threadId } : {}),
      link_preview_options: { is_disabled: true },
    };
  } else if (provider === "feishu") {
    url = String(p.url);
    payload = {
      msg_type: "text",
      content: { text: text.slice(0, 8000) },
      ...(p.signingSecret
        ? {
            timestamp,
            sign: createHmac("sha256", `${timestamp}\n${p.signingSecret}`)
              .update("")
              .digest("base64"),
          }
        : {}),
    };
  } else if (provider === "honk") {
    // Honk replaces a message with the same id, so a retried delivery never adds a duplicate.
    const card = renderHonkCard(message),
      data = (message.data ?? {}) as { alert?: { recovered?: boolean } };
    url = `${new URL(String(p.serverUrl)).origin}/bot${p.token}/sendMessage`;
    payload = {
      title: card.title,
      body: card.body,
      ...(card.html ? { html: card.html } : {}),
      ...(data.alert && !data.alert.recovered ? { level: "timeSensitive" } : {}),
      id: `evumi-${createHash("sha256").update(id).digest("hex").slice(0, 40)}`,
      ...(message.reportUrl.startsWith("https://") ? { url: message.reportUrl } : {}),
    };
  } else if (provider === "bark") {
    url = new URL("/push", String(p.serverUrl)).href;
    payload = {
      device_key: p.deviceKey,
      title: message.title.slice(0, 200),
      body: message.text.slice(0, 4000),
      url: message.reportUrl,
      ...(p.group ? { group: p.group } : {}),
    };
  } else {
    url = String(p.url);
    payload = {
      id,
      type: "analytics.report",
      timestamp: new Date(message.observedAt).toISOString(),
      ...message,
    };
    if (p.bearerToken) headers.authorization = `Bearer ${p.bearerToken}`;
  }
  const body = JSON.stringify(payload);
  if (provider === "webhook")
    headers = {
      ...headers,
      ...webhookHeaders(String(p.signingSecret), id, timestamp, body),
    };
  let response: ProviderResponse;
  try {
    response = await transport(url, body, headers);
  } catch (error) {
    return {
      status:
        error instanceof NotificationTransportError && error.ambiguous
          ? "ambiguous"
          : error instanceof NotificationTransportError &&
              [
                "destination_blocked",
                "destination_changed",
                "payload_too_large",
              ].includes(error.code)
            ? "failed"
            : "retrying",
      code:
        error instanceof NotificationTransportError
          ? error.code
          : "transport_failed",
    };
  }
  let data: any;
  try {
    data = JSON.parse(response.body);
  } catch {
    data = null;
  }
  const retryHeader = response.retryAfter;
  const retryMs = retryHeader
    ? /^\d+(\.\d+)?$/.test(retryHeader)
      ? Number(retryHeader) * 1000
      : Date.parse(retryHeader) - now
    : 0;
  const retryAfterMs = Math.min(
    3600000,
    Math.max(
      0,
      Number.isFinite(retryMs) ? retryMs : 0,
      Number(data?.parameters?.retry_after || 0) * 1000,
    ),
  );
  const code =
    provider === "telegram" || provider === "honk"
      ? data?.error_code
      : provider === "feishu"
        ? (data?.code ?? data?.StatusCode)
        : provider === "bark"
          ? data?.code
          : undefined;
  if (
    response.status === 429 ||
    code === 429 ||
    (provider === "feishu" && [11232, 11233, 99991400].includes(code))
  )
    return { status: "retrying", code: "provider_rate_limited", retryAfterMs };
  // A gateway timeout after the body was written may hide an accepted message. Webhooks dedupe
  // by delivery id and Honk replaces a message with the same id, so those two retry safely.
  if (
    provider !== "webhook" &&
    provider !== "honk" &&
    [502, 504].includes(response.status)
  )
    return { status: "ambiguous", code: "provider_gateway_uncertain" };
  if (
    response.status >= 500 ||
    (typeof code === "number" && code >= 500 && code < 600)
  )
    return { status: "retrying", code: "provider_unavailable", retryAfterMs };
  // Bark echoes the supplied key in this error. Return only a safe, actionable
  // code; never retain the provider message or infer key validity from its length.
  if (
    provider === "bark" &&
    response.status === 400 &&
    code === 400 &&
    typeof data?.message === "string" &&
    data.message.startsWith("failed to get device token:")
  )
    return { status: "failed", code: "bark_device_key_unknown" };
  if (response.status < 200 || response.status >= 300)
    return {
      status: "failed",
      code:
        response.status >= 300 && response.status < 400
          ? "redirect_rejected"
          : response.status === 401 || response.status === 403
            ? "invalid_credentials"
            : "provider_rejected",
    };
  if (provider !== "webhook" && !data)
    return { status: "ambiguous", code: "invalid_provider_receipt" };
  const success =
    provider === "webhook" ||
    ((provider === "telegram" || provider === "honk") && data.ok === true) ||
    (provider === "feishu" && code === 0) ||
    (provider === "bark" && code === 200);
  if (!success) return { status: "failed", code: "provider_business_error" };
  return {
    status: "accepted",
    receipt: {
      provider,
      acceptedAt: now,
      ...(provider === "telegram" &&
      Number.isSafeInteger(data.result?.message_id)
        ? { messageId: String(data.result.message_id) }
        : {}),
      // Honk message ids are integers or short opaque strings.
      ...(provider === "honk" &&
      (Number.isSafeInteger(data.result?.message_id) ||
        (typeof data.result?.message_id === "string" &&
          /^[A-Za-z0-9_-]{1,128}$/.test(data.result.message_id)))
        ? { messageId: String(data.result.message_id) }
        : {}),
    },
  };
}
