import { test, expect } from "bun:test";
import { createServer, request, type Server } from "node:https";
import { readFileSync } from "node:fs";
import {
  createNotificationTransport,
  NotificationTransportError,
} from "./notification-providers";

// Public test-only key/certificate for a local TLS server, never production credentials.
const key = readFileSync(
  new URL(
    "../../../../tests/fixtures/notification-tls/key.pem",
    import.meta.url,
  ),
);
const cert = readFileSync(
  new URL(
    "../../../../tests/fixtures/notification-tls/cert.pem",
    import.meta.url,
  ),
);
async function listen(server: Server) {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as { port: number }).port;
}

test("Bun HTTPS transport dispatches a real body with a pinned destination and original TLS identity", async () => {
  const received: unknown[] = [];
  const server = createServer({ key, cert }, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received.push({
      method: req.method,
      path: req.url,
      host: req.headers.host,
      body: Buffer.concat(chunks).toString(),
    });
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"code":200}');
  });
  const port = await listen(server);
  try {
    const send = createNotificationTransport({
      resolve: async () => [{ address: "1.1.1.1", family: 4 }],
      // Map the already validated destination to our local TLS fixture only.
      request: ((url: URL, options: any, callback: any) => {
        expect(options.hostname).toBe("1.1.1.1");
        expect(options.servername).toBe("notify.evumi.test");
        return request(
          url,
          { ...options, hostname: "127.0.0.1", port, ca: cert },
          callback,
        );
      }) as typeof request,
      timeoutMs: 1000,
    });
    expect(
      await send(
        "https://notify.evumi.test/push",
        '{"device_key":"fixture"}',
        {},
      ),
    ).toEqual({ status: 200, body: '{"code":200}', retryAfter: undefined });
    expect(received).toEqual([
      {
        method: "POST",
        path: "/push",
        host: "notify.evumi.test",
        body: '{"device_key":"fixture"}',
      },
    ]);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("a lost response after dispatch is uncertain and mixed private DNS answers never connect", async () => {
  let received = false;
  const server = createServer({ key, cert }, async (req) => {
    for await (const _chunk of req) {
      /* consume without acknowledging */
    }
    received = true;
  });
  const port = await listen(server);
  const network = {
    request: ((url: URL, options: any, callback: any) =>
      request(
        url,
        { ...options, hostname: "127.0.0.1", port, ca: cert },
        callback,
      )) as typeof request,
    timeoutMs: 150,
  };
  try {
    const send = createNotificationTransport({
      ...network,
      resolve: async () => [{ address: "1.1.1.1", family: 4 }],
    });
    const error = await send("https://notify.evumi.test/push", "{}", {}).catch(
      (error) => error,
    );
    expect(received).toBe(true);
    expect(error).toBeInstanceOf(NotificationTransportError);
    expect(error).toMatchObject({ code: "delivery_timeout", ambiguous: true });
    received = false;
    const blocked = createNotificationTransport({
      ...network,
      resolve: async () => [
        { address: "1.1.1.1", family: 4 },
        { address: "127.0.0.1", family: 4 },
      ],
    });
    await expect(
      blocked("https://notify.evumi.test/push", "{}", {}),
    ).rejects.toMatchObject({ code: "destination_blocked", ambiguous: false });
    expect(received).toBe(false);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("a valid certificate for a different hostname receives no credentials or body", async () => {
  let requests = 0;
  const server = createServer({ key, cert }, (_req, res) => {
    requests++;
    res.end("{}");
  });
  const port = await listen(server);
  try {
    const send = createNotificationTransport({
      resolve: async () => [{ address: "1.1.1.1", family: 4 }],
      request: ((url: URL, options: any, callback: any) =>
        request(
          url,
          { ...options, hostname: "127.0.0.1", port, ca: cert },
          callback,
        )) as typeof request,
      timeoutMs: 1000,
    });
    await expect(
      send("https://wrong.evumi.test/push", '{"secret":"fixture"}', {
        authorization: "Bearer fixture",
      }),
    ).rejects.toMatchObject({ code: "network_error", ambiguous: false });
    expect(requests).toBe(0);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
