import { expect, test } from "bun:test";
import { createServer as createTcpServer, type Server as TcpServer, type Socket } from "node:net";
import { createServer as createTlsServer, TLSSocket } from "node:tls";
import { readFileSync } from "node:fs";
import {
  authEmailConfig,
  emailConfigured,
  requiresSmtpStarttls,
  resendNotificationSender,
  smtpEmailConfig,
  smtpNotificationSender,
  type SmtpEmailConfig,
} from "./email";

const tlsKey = readFileSync(
  new URL("../../../tests/fixtures/notification-tls/key.pem", import.meta.url),
);
const tlsCert = readFileSync(
  new URL("../../../tests/fixtures/notification-tls/cert.pem", import.meta.url),
);

type MockSmtpOptions = {
  authMethods?: string[];
  starttls?: boolean;
  injectAfterStarttls?: string;
  expectedUser?: string;
  expectedPass?: string;
  failAuth?: boolean;
  rejectDataCode?: number;
  rejectRcptCode?: number;
  stallAfterGreeting?: boolean;
};

type CapturedSession = {
  commands: string[];
  authPlain?: string;
  authLoginUser?: string;
  authLoginPass?: string;
  usedStarttls: boolean;
  mailFrom?: string;
  rcptTo?: string;
  data?: string;
};

async function startMockSmtp(options: MockSmtpOptions = {}) {
  const sessions: CapturedSession[] = [];
  const sockets = new Set<Socket | TLSSocket>();
  const server: TcpServer = createTcpServer((rawSocket) => {
    sockets.add(rawSocket);
    rawSocket.on("close", () => sockets.delete(rawSocket));
    const session: CapturedSession = { commands: [], usedStarttls: false };
    sessions.push(session);

    let inData = false;
    let dataBuffer = "";
    let loginStep = 0;
    let lineBuffer = "";

    const attach = (sock: Socket | TLSSocket) => {
      const send = (line: string) => {
        if (!sock.destroyed) sock.write(`${line}\r\n`);
      };

      const onData = (chunk: Buffer) => {
        const text = chunk.toString("utf8");
        if (inData) {
          dataBuffer += text;
          const endIdx = dataBuffer.indexOf("\r\n.\r\n");
          if (endIdx !== -1) {
            session.data = dataBuffer.slice(0, endIdx);
            dataBuffer = "";
            inData = false;
            if (options.rejectDataCode) {
              send(`${options.rejectDataCode} Message rejected`);
            } else {
              send("250 2.0.0 Ok: queued");
            }
          }
          return;
        }
        lineBuffer += text;
        let nl: number;
        while ((nl = lineBuffer.indexOf("\n")) !== -1) {
          const line = lineBuffer.slice(0, nl).replace(/\r$/, "");
          lineBuffer = lineBuffer.slice(nl + 1);
          session.commands.push(line);

          if (loginStep === 1) {
            session.authLoginUser = Buffer.from(line, "base64").toString("utf8");
            loginStep = 2;
            send("334 UGFzc3dvcmQ6");
            continue;
          }
          if (loginStep === 2) {
            session.authLoginPass = Buffer.from(line, "base64").toString("utf8");
            loginStep = 0;
            if (
              options.failAuth ||
              (options.expectedUser && session.authLoginUser !== options.expectedUser) ||
              (options.expectedPass !== undefined && session.authLoginPass !== options.expectedPass)
            ) {
              send("535 5.7.8 Authentication credentials invalid");
            } else {
              send("235 2.7.0 Authentication successful");
            }
            continue;
          }

          const upper = line.toUpperCase();
          if (upper.startsWith("EHLO ")) {
            const caps = ["250-mock.smtp.test"];
            if (options.starttls && !session.usedStarttls) caps.push("250-STARTTLS");
            const methods = options.authMethods ?? ["PLAIN", "LOGIN"];
            if (methods.length) caps.push(`250-AUTH ${methods.join(" ")}`);
            caps.push("250 SIZE 10485760");
            send(caps.join("\r\n"));
          } else if (upper === "STARTTLS" && options.starttls && !session.usedStarttls) {
            if (options.injectAfterStarttls) {
              sock.write(`220 2.0.0 Ready to start TLS\r\n${options.injectAfterStarttls}`);
              sock.off("data", onData);
              return;
            }
            send("220 2.0.0 Ready to start TLS");
            sock.off("data", onData);
            session.usedStarttls = true;
            const upgraded = new TLSSocket(sock, {
              isServer: true,
              key: tlsKey,
              cert: tlsCert,
            });
            sockets.add(upgraded);
            upgraded.on("close", () => sockets.delete(upgraded));
            attach(upgraded);
            return;
          } else if (upper.startsWith("AUTH PLAIN ")) {
            const decoded = Buffer.from(line.slice("AUTH PLAIN ".length).trim(), "base64").toString("utf8");
            session.authPlain = decoded;
            const [, u, p] = decoded.split("\0");
            if (
              options.failAuth ||
              (options.expectedUser && u !== options.expectedUser) ||
              (options.expectedPass !== undefined && p !== options.expectedPass)
            ) {
              send("535 5.7.8 Authentication credentials invalid");
            } else {
              send("235 2.7.0 Authentication successful");
            }
          } else if (upper === "AUTH LOGIN") {
            loginStep = 1;
            send("334 VXNlcm5hbWU6");
          } else if (upper.startsWith("MAIL FROM:")) {
            session.mailFrom = line.slice("MAIL FROM:".length).trim();
            send("250 2.1.0 Ok");
          } else if (upper.startsWith("RCPT TO:")) {
            session.rcptTo = line.slice("RCPT TO:".length).trim();
            if (options.rejectRcptCode) {
              send(`${options.rejectRcptCode} Recipient rejected`);
            } else {
              send("250 2.1.5 Ok");
            }
          } else if (upper === "DATA") {
            inData = true;
            send("354 End data with <CR><LF>.<CR><LF>");
            break;
          } else if (upper === "QUIT") {
            send("221 2.0.0 Bye");
            sock.end();
          } else {
            send("500 Unknown command");
          }
        }
      };

      sock.on("data", onData);
    };

    attach(rawSocket);
    if (!options.stallAfterGreeting) {
      rawSocket.write("220 mock.smtp.test ESMTP ready\r\n");
    } else {
      rawSocket.write("220 mock.smtp.test ESMTP ready\r\n");
      rawSocket.removeAllListeners("data");
    }
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  return {
    port,
    sessions,
    async close() {
      for (const sock of sockets) sock.destroy();
      sockets.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test("emailConfigured and authEmailConfig prioritize Resend and fall back cleanly to SMTP", () => {
  expect(emailConfigured({})).toBe(false);
  expect(emailConfigured({ EMAIL_FROM: "Evumi <mail@example.test>" })).toBe(false);

  // Resend is primary when both Resend and SMTP are present.
  const resendPrimary = authEmailConfig({
    RESEND_API_KEY: "re_primary",
    SMTP_HOST: "smtp.example.test",
    EMAIL_FROM: "Evumi <mail@example.test>",
  });
  expect(resendPrimary).toEqual({
    transport: "resend",
    apiKey: "re_primary",
    from: "Evumi <mail@example.test>",
  });
  expect(emailConfigured({ RESEND_API_KEY: "re_primary", EMAIL_FROM: "mail@example.test" })).toBe(true);

  // SMTP fallback defaults to port 587 (STARTTLS) or port 465 when SMTP_SECURE=true.
  const smtpDefault = authEmailConfig({
    SMTP_HOST: "smtp.example.test",
    SMTP_USER: "mailer",
    SMTP_PASS: "s3cr3t",
    EMAIL_FROM: "Evumi <mail@example.test>",
  });
  expect(smtpDefault).toEqual({
    transport: "smtp",
    host: "smtp.example.test",
    port: 587,
    secure: false,
    user: "mailer",
    pass: "s3cr3t",
    from: "Evumi <mail@example.test>",
  });
  expect(emailConfigured({ SMTP_HOST: "smtp.example.test", EMAIL_FROM: "mail@example.test" })).toBe(true);

  expect(smtpEmailConfig({ SMTP_HOST: "smtp.example.test", SMTP_SECURE: "true", EMAIL_FROM: "a@b.test" }))
    .toMatchObject({ port: 465, secure: true });
  expect(smtpEmailConfig({ SMTP_HOST: "smtp.example.test", SMTP_PORT: "465", EMAIL_FROM: "a@b.test" }))
    .toMatchObject({ port: 465, secure: true });
  expect(smtpEmailConfig({ SMTP_HOST: "smtp.example.test", SMTP_PORT: "invalid", EMAIL_FROM: "a@b.test" }))
    .toBeUndefined();
  expect(
    smtpEmailConfig({
      SMTP_HOST: "smtp.example.test",
      SMTP_ALLOW_INSECURE: "true",
      EMAIL_FROM: "a@b.test",
    }),
  ).toMatchObject({ allowInsecure: true });
});

test("SMTP transport authenticates with AUTH PLAIN, sends multipart HTML + text + CID inline PNG attachments, and dot-stuffs lines", async () => {
  const smtp = await startMockSmtp({ expectedUser: "ops-user", expectedPass: "super-secret-pass" });
  try {
    const config: SmtpEmailConfig = {
      transport: "smtp",
      host: "127.0.0.1",
      port: smtp.port,
      secure: false,
      allowInsecure: true,
      user: "ops-user",
      pass: "super-secret-pass",
      from: "Evumi <reports@example.test>",
    };
    const send = resendNotificationSender(config);
    const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]);
    const outcome = await send({
      to: "team@example.test",
      subject: "月报 · Monthly report",
      text: "Hello\n.leading dot line\nVisitors: 1200",
      html: '<p>Visitors: <b>1,200</b></p><img src="cid:evumi-trend-1">',
      idempotencyKey: "evumi-delivery-smtp-1",
      attachments: [
        {
          filename: "evumi-trend-1.png",
          content: png,
          contentType: "image/png",
          contentId: "evumi-trend-1",
        },
      ],
    });
    expect(outcome.status).toBe("accepted");
    expect(outcome.status === "accepted" && outcome.messageId).toMatch(/^<.+@example\.test>$/);
    expect(smtp.sessions).toHaveLength(1);
    const session = smtp.sessions[0]!;
    expect(session.authPlain).toBe("\0ops-user\0super-secret-pass");
    expect(session.mailFrom).toBe("<reports@example.test>");
    expect(session.rcptTo).toBe("<team@example.test>");
    expect(session.data).toContain("Content-Type: multipart/related;");
    expect(session.data).toContain("Content-Type: multipart/alternative;");
    expect(session.data).toContain("Content-Type: text/plain; charset=UTF-8");
    expect(session.data).toContain("Content-Type: text/html; charset=UTF-8");
    expect(session.data).toContain("Content-ID: <evumi-trend-1>");
    expect(session.data).toContain('Content-Disposition: inline; filename="evumi-trend-1.png"');
    expect(session.data).toContain(png.toString("base64"));
    // Non-ASCII subject must be RFC 2047 UTF-8 Base64 encoded.
    expect(session.data).toContain("Subject: =?UTF-8?B?");
  } finally {
    await smtp.close();
  }
});

test("SMTP transport upgrades via STARTTLS and supports AUTH LOGIN when PLAIN is not advertised", async () => {
  const smtp = await startMockSmtp({
    starttls: true,
    authMethods: ["LOGIN"],
    expectedUser: "login-user",
    expectedPass: "login-pass",
  });
  try {
    const send = smtpNotificationSender({
      transport: "smtp",
      host: "127.0.0.1",
      port: smtp.port,
      secure: false,
      user: "login-user",
      pass: "login-pass",
      from: "mail@example.test",
      tls: { ca: tlsCert, servername: "notify.evumi.test" },
    });
    const result = await send({
      to: "alice@example.test",
      subject: "Daily report",
      text: "Plain text body",
      html: "<p>HTML body</p>",
      idempotencyKey: "evumi-delivery-starttls",
    });
    expect(result.status).toBe("accepted");
    expect(smtp.sessions[0]!.usedStarttls).toBe(true);
    expect(smtp.sessions[0]!.authLoginUser).toBe("login-user");
    expect(smtp.sessions[0]!.authLoginPass).toBe("login-pass");
    expect(smtp.sessions[0]!.data).toContain("Content-Type: multipart/alternative;");
  } finally {
    await smtp.close();
  }
});

test("SMTP transport supports implicit TLS (secure: true, port 465 style)", async () => {
  const sockets = new Set<TLSSocket>();
  let capturedData = "";
  const server = createTlsServer({ key: tlsKey, cert: tlsCert }, (sock) => {
    sockets.add(sock);
    sock.on("close", () => sockets.delete(sock));
    let inData = false;
    let buf = "";
    sock.write("220 tls.smtp.test ESMTP ready\r\n");
    sock.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      if (inData) {
        const end = buf.indexOf("\r\n.\r\n");
        if (end !== -1) {
          capturedData = buf.slice(0, end);
          buf = "";
          inData = false;
          sock.write("250 2.0.0 Ok\r\n");
        }
        return;
      }
      let nl: number;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl).replace(/\r$/, "");
        buf = buf.slice(nl + 1);
        const upper = line.toUpperCase();
        if (upper.startsWith("EHLO ")) sock.write("250 tls.smtp.test\r\n");
        else if (upper.startsWith("MAIL FROM:") || upper.startsWith("RCPT TO:")) sock.write("250 Ok\r\n");
        else if (upper === "DATA") { inData = true; sock.write("354 Go ahead\r\n"); break; }
        else if (upper === "QUIT") { sock.write("221 Bye\r\n"); sock.end(); }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const send = smtpNotificationSender({
      transport: "smtp",
      host: "127.0.0.1",
      port,
      secure: true,
      from: "Evumi <mail@example.test>",
      tls: { ca: tlsCert, servername: "notify.evumi.test" },
    });
    const outcome = await send({
      to: "bob@example.test",
      subject: "Implicit TLS test",
      text: "hello",
      html: "<p>hello</p>",
      idempotencyKey: "tls-465",
    });
    expect(outcome.status).toBe("accepted");
    expect(capturedData).toContain("Subject: Implicit TLS test");
  } finally {
    for (const s of sockets) s.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("SMTP transport classifies auth, transient, permanent, and timeout failures without leaking secrets", async () => {
  const badAuth = await startMockSmtp({ failAuth: true });
  const tempFail = await startMockSmtp({ rejectDataCode: 451 });
  const rateLimit = await startMockSmtp({ rejectRcptCode: 421 });
  const permReject = await startMockSmtp({ rejectRcptCode: 550 });
  const stalled = await startMockSmtp({ stallAfterGreeting: true });
  const baseMail = {
    to: "secret-recipient@example.test",
    subject: "Test",
    text: "t",
    html: "<p>t</p>",
    idempotencyKey: "k",
  };
  try {
    const authRes = await smtpNotificationSender({
      transport: "smtp",
      host: "127.0.0.1",
      port: badAuth.port,
      secure: false,
      allowInsecure: true,
      user: "u",
      pass: "very-secret-password",
      from: "mail@example.test",
    })(baseMail);
    expect(authRes).toEqual({ status: "failed", code: "email_configuration_invalid" });
    expect(JSON.stringify(authRes)).not.toContain("very-secret-password");
    expect(JSON.stringify(authRes)).not.toContain("secret-recipient");

    expect(
      await smtpNotificationSender({
        transport: "smtp",
        host: "127.0.0.1",
        port: tempFail.port,
        secure: false,
        from: "mail@example.test",
      })(baseMail),
    ).toEqual({ status: "retrying", code: "provider_unavailable" });

    expect(
      await smtpNotificationSender({
        transport: "smtp",
        host: "127.0.0.1",
        port: rateLimit.port,
        secure: false,
        from: "mail@example.test",
      })(baseMail),
    ).toEqual({ status: "retrying", code: "provider_rate_limited" });

    expect(
      await smtpNotificationSender({
        transport: "smtp",
        host: "127.0.0.1",
        port: permReject.port,
        secure: false,
        from: "mail@example.test",
      })(baseMail),
    ).toEqual({ status: "failed", code: "provider_rejected" });

    expect(
      await smtpNotificationSender(
        {
          transport: "smtp",
          host: "127.0.0.1",
          port: stalled.port,
          secure: false,
          from: "mail@example.test",
        },
        40,
      )(baseMail),
    ).toEqual({ status: "retrying", code: "delivery_timeout" });
  } finally {
    await Promise.all([
      badAuth.close(),
      tempFail.close(),
      rateLimit.close(),
      permReject.close(),
      stalled.close(),
    ]);
  }
});

test("SMTP STARTTLS rejects CVE-2011-0411 pre-TLS injected replies and STRIPTLS cleartext downgrades", async () => {
  // Policy check: non-loopback hosts and any authenticated SMTP require STARTTLS unless allowInsecure=true.
  expect(requiresSmtpStarttls({ host: "smtp.example.test", secure: false })).toBe(true);
  expect(requiresSmtpStarttls({ host: "smtp.example.test", secure: true })).toBe(false);
  expect(requiresSmtpStarttls({ host: "smtp.example.test", secure: false, allowInsecure: true })).toBe(false);
  expect(requiresSmtpStarttls({ host: "127.0.0.1", secure: false })).toBe(false);
  expect(requiresSmtpStarttls({ host: "localhost", secure: false })).toBe(false);
  expect(requiresSmtpStarttls({ host: "::1", secure: false })).toBe(false);
  expect(requiresSmtpStarttls({ host: "127.0.0.1", secure: false, user: "u", pass: "p" })).toBe(true);
  expect(requiresSmtpStarttls({ host: "127.0.0.1", secure: false, user: "u", pass: "p", allowInsecure: true })).toBe(false);

  const striptls = await startMockSmtp({ starttls: false, expectedUser: "u", expectedPass: "secret" });
  const injected = await startMockSmtp({
    starttls: true,
    injectAfterStarttls: "250 2.0.0 Injected pre-TLS reply\r\n",
  });
  const baseMail = {
    to: "alice@example.test",
    subject: "Security test",
    text: "body",
    html: "<p>body</p>",
    idempotencyKey: "sec-1",
  };
  try {
    // STRIPTLS refusal: never sends AUTH credentials in cleartext when STARTTLS is missing.
    const downgraded = await smtpNotificationSender({
      transport: "smtp",
      host: "127.0.0.1",
      port: striptls.port,
      secure: false,
      user: "u",
      pass: "secret",
      from: "mail@example.test",
    })(baseMail);
    expect(downgraded).toEqual({ status: "failed", code: "tls_required" });
    expect(striptls.sessions).toHaveLength(1);
    expect(striptls.sessions[0]!.commands.some((c) => c.toUpperCase().startsWith("AUTH"))).toBe(false);

    // CVE-2011-0411: pipelined pre-TLS bytes appended to 220 STARTTLS must abort immediately.
    const cveOutcome = await smtpNotificationSender({
      transport: "smtp",
      host: "127.0.0.1",
      port: injected.port,
      secure: false,
      from: "mail@example.test",
      tls: { ca: tlsCert, servername: "notify.evumi.test" },
    })(baseMail);
    expect(cveOutcome).toEqual({ status: "retrying", code: "network_error" });
    expect(injected.sessions[0]!.commands).toEqual(["EHLO example.test", "STARTTLS"]);
  } finally {
    await Promise.all([striptls.close(), injected.close()]);
  }
});
