import { randomBytes, randomUUID } from "node:crypto";
import { connect as netConnect, type Socket } from "node:net";
import { connect as tlsConnect, type TLSSocket } from "node:tls";
import { emailOTP } from "better-auth/plugins";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { checkEmailQuota, consumeEmailQuota, EMAIL_DAILY_LIMIT_MESSAGE, type ControlDatabase } from "@evumi/db";
import { Resend } from "resend";
import { otpEmail, invitationEmail, twoFactorLockoutEmail, type OtpMessage, type InvitationMessage, type TwoFactorLockoutMessage } from './email-templates';
export type { OtpMessage, InvitationMessage, TwoFactorLockoutMessage } from './email-templates';

export type ResendEmailConfig = {
  transport?: "resend";
  apiKey: string;
  from: string;
};
export type SmtpEmailConfig = {
  transport: "smtp";
  host: string;
  port: number;
  secure: boolean;
  user?: string;
  pass?: string;
  from: string;
  /** Explicit opt-in to allow cleartext SMTP/AUTH when STARTTLS is unavailable. */
  allowInsecure?: boolean;
  /** Optional TLS overrides (primarily for self-signed CAs or tests). */
  tls?: { ca?: string | Buffer; rejectUnauthorized?: boolean; servername?: string };
};
export type AuthEmail = ResendEmailConfig | SmtpEmailConfig;

export function smtpEmailConfig(env: Record<string, string | undefined> = process.env): SmtpEmailConfig | undefined {
  const host = env.SMTP_HOST?.trim(), from = env.EMAIL_FROM?.trim();
  if (!host || !from || /[\s\r\n\x00]/.test(host) || /[\r\n\x00]/.test(from)) return undefined;
  const rawSecure = env.SMTP_SECURE?.trim().toLowerCase();
  const explicitSecure =
    rawSecure === "true" || rawSecure === "1"
      ? true
      : rawSecure === "false" || rawSecure === "0"
        ? false
        : undefined;
  const rawPort = env.SMTP_PORT?.trim();
  const port = rawPort ? Number(rawPort) : explicitSecure === true ? 465 : 587;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined;
  const secure = explicitSecure ?? port === 465;
  const user = env.SMTP_USER?.trim() || undefined;
  const pass = env.SMTP_PASS !== undefined && env.SMTP_PASS !== "" ? env.SMTP_PASS : undefined;
  const rawAllowInsecure = env.SMTP_ALLOW_INSECURE?.trim().toLowerCase();
  const allowInsecure = rawAllowInsecure === "true" || rawAllowInsecure === "1";
  return {
    transport: "smtp",
    host,
    port,
    secure,
    ...(user ? { user } : {}),
    ...(pass !== undefined ? { pass } : {}),
    ...(allowInsecure ? { allowInsecure: true } : {}),
    from,
  };
}

export function authEmailConfig(env: Record<string, string | undefined> = process.env): AuthEmail | undefined {
  const apiKey = env.RESEND_API_KEY?.trim(), from = env.EMAIL_FROM?.trim();
  if (apiKey && from) return { transport: "resend", apiKey, from };
  return smtpEmailConfig(env);
}

/** True when either Resend (primary) or generic SMTP (fallback) is configured. */
export function emailConfigured(env: Record<string, string | undefined> = process.env): boolean {
  return !!authEmailConfig(env);
}

export type OtpSender = (message: OtpMessage) => Promise<void>;
export type InvitationSender = (message: InvitationMessage) => Promise<void>;
export type TwoFactorLockoutSender = (message: TwoFactorLockoutMessage) => Promise<void>;

export function limitEmailDelivery<T extends { email: string }>(db: ControlDatabase, send: (message: T) => Promise<void>) {
  return async (message: T) => {
    try { consumeEmailQuota(db, message.email); }
    catch (error) { if (error instanceof Error && error.message === EMAIL_DAILY_LIMIT_MESSAGE) throw dailyLimitError(); throw error; }
    await send(message);
  };
}
function dailyLimitError() { return new APIError('TOO_MANY_REQUESTS', { code: 'EMAIL_DAILY_LIMIT', message: EMAIL_DAILY_LIMIT_MESSAGE }); }
function deliveryError(error: unknown) {
  return error instanceof APIError && error.body?.code === 'EMAIL_DAILY_LIMIT'
    ? error : new APIError('SERVICE_UNAVAILABLE', { message: 'Verification email could not be sent. Please try again.' });
}

// --- Dependency-free SMTP client & MIME builder (RFC 5321 / 3207 / 4954 / 2045 / 2387) ---

export class SmtpError extends Error {
  constructor(
    readonly code: string,
    readonly smtpStatus?: number,
  ) {
    super(code);
  }
}

const HEADER_UNSAFE = /[\r\n\x00]/;
const MAILBOX_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/;

function extractMailbox(raw: string): string {
  if (HEADER_UNSAFE.test(raw)) throw new SmtpError("email_configuration_invalid");
  const trimmed = raw.trim();
  const angle = trimmed.match(/<([^<>\s]+)>$/);
  const addr = angle ? angle[1]! : trimmed;
  if (!MAILBOX_RE.test(addr)) throw new SmtpError("email_configuration_invalid");
  return addr;
}

function encodeHeaderWord(value: string): string {
  if (HEADER_UNSAFE.test(value)) throw new SmtpError("email_configuration_invalid");
  if (/^[\x20-\x7e]*$/.test(value)) return value;
  return `=?UTF-8?B?${Buffer.from(value, "utf8").toString("base64")}?=`;
}

function formatFromHeader(from: string): string {
  if (HEADER_UNSAFE.test(from)) throw new SmtpError("email_configuration_invalid");
  const trimmed = from.trim();
  const match = trimmed.match(/^(.*)<([^<>\s]+)>$/);
  if (!match) return extractMailbox(trimmed);
  const display = match[1]!.trim().replace(/^"(.*)"$/, "$1");
  const addr = extractMailbox(match[2]!);
  if (!display) return `<${addr}>`;
  if (/^[\x20-\x7e]*$/.test(display)) {
    const safe = display.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    return `"${safe}" <${addr}>`;
  }
  return `${encodeHeaderWord(display)} <${addr}>`;
}

function wrapBase64(data: Buffer): string {
  const b64 = data.toString("base64");
  const lines: string[] = [];
  for (let i = 0; i < b64.length; i += 76) lines.push(b64.slice(i, i + 76));
  return lines.join("\r\n");
}

function safeParam(value: string): string {
  if (HEADER_UNSAFE.test(value)) throw new SmtpError("email_configuration_invalid");
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

export type SmtpMailInput = {
  from: string;
  to: string;
  subject: string;
  text: string;
  html: string;
  attachments?: { filename: string; content: Buffer; contentType: string; contentId: string }[];
};

export function buildMimeMessage(input: SmtpMailInput): {
  envelopeFrom: string;
  envelopeTo: string;
  messageId: string;
  raw: string;
} {
  const envelopeFrom = extractMailbox(input.from);
  const envelopeTo = extractMailbox(input.to);
  const fromDomain = envelopeFrom.slice(envelopeFrom.lastIndexOf("@") + 1);
  const messageId = `<${randomUUID()}@${fromDomain}>`;
  const altBoundary = `evumi-alt-${randomBytes(12).toString("hex")}`;
  const altBody = [
    `--${altBoundary}`,
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    wrapBase64(Buffer.from(input.text, "utf8")),
    `--${altBoundary}`,
    "Content-Type: text/html; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    wrapBase64(Buffer.from(input.html, "utf8")),
    `--${altBoundary}--`,
  ].join("\r\n");

  const headers = [
    `From: ${formatFromHeader(input.from)}`,
    `To: ${envelopeTo}`,
    `Subject: ${encodeHeaderWord(input.subject)}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: ${messageId}`,
    "MIME-Version: 1.0",
  ];

  let body: string;
  if (input.attachments?.length) {
    const relBoundary = `evumi-rel-${randomBytes(12).toString("hex")}`;
    headers.push(`Content-Type: multipart/related; boundary="${relBoundary}"`);
    const parts = [
      `--${relBoundary}`,
      `Content-Type: multipart/alternative; boundary="${altBoundary}"`,
      "",
      altBody,
    ];
    for (const att of input.attachments) {
      if (HEADER_UNSAFE.test(att.contentType) || HEADER_UNSAFE.test(att.contentId)) {
        throw new SmtpError("email_configuration_invalid");
      }
      const filename = safeParam(att.filename);
      const cid = att.contentId.replace(/^<|>$/g, "");
      parts.push(
        `--${relBoundary}`,
        `Content-Type: ${att.contentType}; name="${filename}"`,
        "Content-Transfer-Encoding: base64",
        `Content-Disposition: inline; filename="${filename}"`,
        `Content-ID: <${cid}>`,
        "",
        wrapBase64(att.content),
      );
    }
    parts.push(`--${relBoundary}--`);
    body = parts.join("\r\n");
  } else {
    headers.push(`Content-Type: multipart/alternative; boundary="${altBoundary}"`);
    body = altBody;
  }

  return {
    envelopeFrom,
    envelopeTo,
    messageId,
    raw: `${headers.join("\r\n")}\r\n\r\n${body}\r\n`,
  };
}

function dotStuff(raw: string): string {
  return raw.replace(/\r?\n/g, "\r\n").replace(/(^|\r\n)\./g, "$1..");
}

type SmtpReply = { code: number; lines: string[] };

class SmtpConnection {
  private socket: Socket | TLSSocket;
  private buffer = "";
  private pendingLines: string[] = [];
  private replies: SmtpReply[] = [];
  private waiters: { resolve: (r: SmtpReply) => void; reject: (e: Error) => void }[] = [];
  private fatal: Error | null = null;
  private readonly onData: (chunk: Buffer) => void;
  private readonly onError: (err: Error) => void;
  private readonly onClose: () => void;

  constructor(socket: Socket | TLSSocket) {
    this.socket = socket;
    this.onData = (chunk: Buffer) => this.handleData(chunk);
    this.onError = () => this.fail(new SmtpError("network_error"));
    this.onClose = () => this.fail(new SmtpError("network_error"));
    this.attach(socket);
  }

  private attach(socket: Socket | TLSSocket) {
    socket.on("data", this.onData);
    socket.on("error", this.onError);
    socket.on("close", this.onClose);
  }

  private detach(socket: Socket | TLSSocket) {
    socket.off("data", this.onData);
    socket.off("error", this.onError);
    socket.off("close", this.onClose);
  }

  private fail(err: Error) {
    if (this.fatal) return;
    this.fatal = err;
    while (this.waiters.length) this.waiters.shift()!.reject(err);
  }

  private handleData(chunk: Buffer) {
    this.buffer += chunk.toString("utf8");
    let nl: number;
    while ((nl = this.buffer.indexOf("\n")) !== -1) {
      const line = this.buffer.slice(0, nl).replace(/\r$/, "");
      this.buffer = this.buffer.slice(nl + 1);
      const match = line.match(/^(\d{3})([ -]?)(.*)$/);
      if (!match) {
        this.fail(new SmtpError("network_error"));
        return;
      }
      const code = Number(match[1]);
      const sep = match[2];
      this.pendingLines.push(match[3]!);
      if (sep !== "-") {
        const reply: SmtpReply = { code, lines: this.pendingLines };
        this.pendingLines = [];
        if (this.waiters.length) this.waiters.shift()!.resolve(reply);
        else this.replies.push(reply);
      }
    }
  }

  readReply(): Promise<SmtpReply> {
    if (this.replies.length) return Promise.resolve(this.replies.shift()!);
    if (this.fatal) return Promise.reject(this.fatal);
    return new Promise((resolve, reject) => {
      this.waiters.push({ resolve, reject });
    });
  }

  write(data: string): Promise<void> {
    if (this.fatal) return Promise.reject(this.fatal);
    return new Promise((resolve, reject) => {
      this.socket.write(data, "utf8", (err) => {
        if (err) reject(new SmtpError("network_error"));
        else resolve();
      });
    });
  }

  async command(cmd: string): Promise<SmtpReply> {
    await this.write(`${cmd}\r\n`);
    return this.readReply();
  }

  async upgradeTls(options: { servername: string; ca?: string | Buffer; rejectUnauthorized?: boolean }): Promise<void> {
    const plain = this.socket;
    this.detach(plain);
    // CVE-2011-0411: reject any pre-TLS buffered data or pipelined replies injected
    // alongside the 220 STARTTLS response before upgrading to TLS.
    if (this.buffer.length > 0 || this.pendingLines.length > 0 || this.replies.length > 0) {
      this.buffer = "";
      this.pendingLines = [];
      this.replies = [];
      plain.destroy();
      throw new SmtpError("network_error");
    }
    this.buffer = "";
    this.pendingLines = [];
    this.replies = [];
    const tlsSocket = await new Promise<TLSSocket>((resolve, reject) => {
      const upgraded = tlsConnect({
        socket: plain,
        servername: options.servername,
        ...(options.ca ? { ca: options.ca } : {}),
        ...(options.rejectUnauthorized !== undefined ? { rejectUnauthorized: options.rejectUnauthorized } : {}),
      });
      const onConnect = () => {
        upgraded.off("error", onErr);
        resolve(upgraded);
      };
      const onErr = () => {
        upgraded.off("secureConnect", onConnect);
        reject(new SmtpError("network_error"));
      };
      upgraded.once("secureConnect", onConnect);
      upgraded.once("error", onErr);
    });
    this.socket = tlsSocket;
    this.attach(tlsSocket);
  }

  destroy() {
    this.detach(this.socket);
    this.socket.destroy();
  }
}

function classifySmtpReply(reply: SmtpReply, isAuth = false): SmtpError {
  if (isAuth && [530, 534, 535, 538].includes(reply.code)) {
    return new SmtpError("email_configuration_invalid", reply.code);
  }
  if (reply.code === 421) return new SmtpError("provider_rate_limited", reply.code);
  if (reply.code >= 400 && reply.code < 500) return new SmtpError("provider_unavailable", reply.code);
  if ([530, 534, 535, 538].includes(reply.code)) return new SmtpError("email_configuration_invalid", reply.code);
  return new SmtpError("provider_rejected", reply.code);
}

function parseEhloCapabilities(lines: string[]) {
  let starttls = false;
  const authMethods = new Set<string>();
  for (const line of lines.slice(1)) {
    const upper = line.trim().toUpperCase();
    if (upper === "STARTTLS") starttls = true;
    const authMatch = upper.match(/^AUTH(?:=|\s+)(.+)$/);
    if (authMatch) {
      for (const method of authMatch[1]!.split(/\s+/)) {
        if (method) authMethods.add(method);
      }
    }
  }
  return { starttls, authMethods };
}

function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return normalized === "localhost" || normalized === "127.0.0.1" || normalized === "::1";
}

/**
 * Returns true when an SMTP connection without implicit TLS must upgrade via STARTTLS
 * rather than proceeding in cleartext (protects against STRIPTLS downgrade attacks).
 */
export function requiresSmtpStarttls(
  config: Pick<SmtpEmailConfig, "host" | "secure" | "user" | "pass" | "allowInsecure">,
): boolean {
  if (config.secure || config.allowInsecure) return false;
  return Boolean(config.user || config.pass) || !isLoopbackHost(config.host);
}

/** Send one email directly over SMTP (implicit TLS or TCP + automatic STARTTLS). */
export async function sendSmtpMail(
  config: SmtpEmailConfig,
  input: Omit<SmtpMailInput, "from"> & { from?: string },
  timeoutMs = 15000,
): Promise<{ messageId: string }> {
  const mime = buildMimeMessage({ ...input, from: input.from ?? config.from });
  const ehloHost = mime.envelopeFrom.slice(mime.envelopeFrom.lastIndexOf("@") + 1) || "localhost";
  const servername = config.tls?.servername ?? config.host;

  const session: { conn: SmtpConnection | null } = { conn: null };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const run = async (): Promise<{ messageId: string }> => {
    const rawSocket = await new Promise<Socket | TLSSocket>((resolve, reject) => {
      const sock = config.secure
        ? tlsConnect({
            host: config.host,
            port: config.port,
            servername,
            ...(config.tls?.ca ? { ca: config.tls.ca } : {}),
            ...(config.tls?.rejectUnauthorized !== undefined ? { rejectUnauthorized: config.tls.rejectUnauthorized } : {}),
          })
        : netConnect({ host: config.host, port: config.port });
      const event = config.secure ? "secureConnect" : "connect";
      const onReady = () => {
        sock.off("error", onErr);
        resolve(sock);
      };
      const onErr = () => {
        sock.off(event, onReady);
        sock.destroy();
        reject(new SmtpError("network_error"));
      };
      sock.once(event, onReady);
      sock.once("error", onErr);
    });

    const conn = new SmtpConnection(rawSocket);
    session.conn = conn;
    const greeting = await conn.readReply();
    if (greeting.code !== 220) throw classifySmtpReply(greeting);

    let ehlo = await conn.command(`EHLO ${ehloHost}`);
    if (ehlo.code !== 250) throw classifySmtpReply(ehlo);
    let caps = parseEhloCapabilities(ehlo.lines);

    if (!config.secure && caps.starttls) {
      const stls = await conn.command("STARTTLS");
      if (stls.code !== 220) throw classifySmtpReply(stls);
      await conn.upgradeTls({
        servername,
        ca: config.tls?.ca,
        rejectUnauthorized: config.tls?.rejectUnauthorized,
      });
      ehlo = await conn.command(`EHLO ${ehloHost}`);
      if (ehlo.code !== 250) throw classifySmtpReply(ehlo);
      caps = parseEhloCapabilities(ehlo.lines);
    } else if (requiresSmtpStarttls(config)) {
      throw new SmtpError("tls_required");
    }

    if (config.user) {
      const user = config.user;
      const pass = config.pass ?? "";
      const tryLogin = async () => {
        const start = await conn.command("AUTH LOGIN");
        if (start.code !== 334) throw classifySmtpReply(start, true);
        const uReply = await conn.command(Buffer.from(user, "utf8").toString("base64"));
        if (uReply.code !== 334) throw classifySmtpReply(uReply, true);
        const pReply = await conn.command(Buffer.from(pass, "utf8").toString("base64"));
        if (pReply.code !== 235) throw classifySmtpReply(pReply, true);
      };
      const preferPlain = caps.authMethods.size === 0 || caps.authMethods.has("PLAIN");
      if (preferPlain) {
        const token = Buffer.from(`\0${user}\0${pass}`, "utf8").toString("base64");
        const auth = await conn.command(`AUTH PLAIN ${token}`);
        if (auth.code === 504 && caps.authMethods.has("LOGIN")) {
          await tryLogin();
        } else if (auth.code !== 235) {
          throw classifySmtpReply(auth, true);
        }
      } else if (caps.authMethods.has("LOGIN")) {
        await tryLogin();
      } else {
        throw new SmtpError("email_configuration_invalid");
      }
    }

    const mailFrom = await conn.command(`MAIL FROM:<${mime.envelopeFrom}>`);
    if (mailFrom.code !== 250) throw classifySmtpReply(mailFrom);

    const rcptTo = await conn.command(`RCPT TO:<${mime.envelopeTo}>`);
    if (rcptTo.code !== 250 && rcptTo.code !== 251) throw classifySmtpReply(rcptTo);

    const dataStart = await conn.command("DATA");
    if (dataStart.code !== 354) throw classifySmtpReply(dataStart);

    await conn.write(`${dotStuff(mime.raw)}\r\n.\r\n`);
    const accepted = await conn.readReply();
    if (accepted.code !== 250) throw classifySmtpReply(accepted);

    // Best-effort QUIT; the message is already accepted by the server.
    await conn.command("QUIT").catch(() => {});
    return { messageId: mime.messageId };
  };

  try {
    return await Promise.race([
      run(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          session.conn?.destroy();
          reject(new SmtpError("delivery_timeout"));
        }, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    session.conn?.destroy();
  }
}

// Same passwordless flow as meme: Better Auth owns OTP generation, verification,
// expiry and sessions; Resend or SMTP only transports the email. Never log an OTP.
export function resendOtpSender(config: AuthEmail): OtpSender {
  return authSender(config, otpEmail, 'Verification email could not be sent. Please try again.');
}
export function resendInvitationSender(config: AuthEmail): InvitationSender {
  return authSender(config, invitationEmail, 'Invitation email could not be sent. Please retry or copy the invitation link.');
}
/**
 * Not routed through the per-recipient daily quota: that quota also gates sign-in codes, and an
 * attacker holding the password could spend it with lockouts. Lockout escalation bounds these mails.
 */
export function resendTwoFactorLockoutSender(config: AuthEmail): TwoFactorLockoutSender {
  return authSender(config, twoFactorLockoutEmail, 'Security email could not be sent.');
}
function authSender<T extends { email: string }>(config: AuthEmail, template: (message: T) => { subject: string; text: string; html: string }, error: string) {
  if (config.transport === "smtp") {
    return async (message: T) => {
      try {
        await sendSmtpMail(config, { to: message.email, ...template(message) });
      } catch {
        throw new APIError("SERVICE_UNAVAILABLE", { message: error });
      }
    };
  }
  const resend = new Resend(config.apiKey);
  return async (message: T) => {
    try {
      const result = await resend.emails.send({
        from: config.from, to: message.email, ...template(message),
      });
      if (result.error) throw new Error("Provider rejected email");
    } catch {
      // Provider errors may contain recipient/configuration details.
      throw new APIError("SERVICE_UNAVAILABLE", { message: error });
    }
  };
}
export function emailPlugin(allowSignup: boolean, send: OtpSender, db: ControlDatabase) {
  const failures = new WeakMap<Request, APIError>();
  const plugin = emailOTP({ otpLength: 6, expiresIn: 600, allowedAttempts: 5,
    storeOTP: "hashed", disableSignUp: !allowSignup,
    rateLimit: { window: 60, max: 3 },
    async sendVerificationOTP(message, ctx) {
      try { await send(message); }
      catch (error) {
        // Better Auth intentionally swallows mail callback failures. Preserve a
        // request-local failure for our after hook so the UI never claims sent.
        if (ctx?.request) failures.set(ctx.request, deliveryError(error));
        else throw deliveryError(error);
      }
    },
  });
  return { ...plugin, hooks: { ...plugin.hooks, before: [{
    matcher: (ctx: {path?: string}) => ['/email-otp/send-verification-otp','/email-otp/request-password-reset','/forget-password/email-otp'].includes(ctx.path || ''),
    handler: createAuthMiddleware(async ctx => {
      // Reject known exhaustion before Better Auth replaces a valid OTP. The
      // shared sender still reserves atomically against concurrent deliveries.
      if (typeof ctx.body?.email === 'string') {
        try { checkEmailQuota(db, ctx.body.email); }
        catch (error) { if (error instanceof Error && error.message === EMAIL_DAILY_LIMIT_MESSAGE) throw dailyLimitError(); throw error; }
      }
    }),
  }], after: [...plugin.hooks.after, {
    matcher: () => true,
    handler: createAuthMiddleware(async ctx => {
      if (ctx.request && failures.has(ctx.request)) {
        const error = failures.get(ctx.request)!;
        failures.delete(ctx.request);
        throw error;
      }
    }),
  }] } };
}

export type NotificationEmail = { to: string; subject: string; text: string; html: string; idempotencyKey: string; attachments?: { filename: string; content: Buffer; contentType: string; contentId: string }[] };
export type NotificationEmailOutcome =
  | { status: "accepted"; messageId?: string }
  | { status: "failed" | "retrying"; code: string };
export type NotificationEmailSender = (email: NotificationEmail) => Promise<NotificationEmailOutcome>;
const retryableEmailErrors: Record<string, string> = {
  rate_limit_exceeded: "provider_rate_limited",
  concurrent_idempotent_requests: "provider_rate_limited",
  application_error: "provider_unavailable",
  internal_server_error: "provider_unavailable",
};
const configurationEmailErrors = ["missing_api_key", "restricted_api_key", "invalid_api_key", "invalid_from_address", "invalid_access", "invalid_region"];

/** Notification mail through a generic SMTP server (supporting inline CID attachments). */
export function smtpNotificationSender(config: SmtpEmailConfig, timeoutMs = 15000): NotificationEmailSender {
  return async ({ to, subject, text, html, attachments }) => {
    try {
      const result = await sendSmtpMail(config, { to, subject, text, html, attachments }, timeoutMs);
      return { status: "accepted", messageId: result.messageId };
    } catch (error) {
      if (error instanceof SmtpError) {
        const failed =
          error.code === "email_configuration_invalid" ||
          error.code === "provider_rejected" ||
          error.code === "tls_required";
        return { status: failed ? "failed" : "retrying", code: error.code };
      }
      return { status: "retrying", code: "network_error" };
    }
  };
}

/**
 * Notification mail through the deployment's email transport (Resend primary, or SMTP fallback).
 * Resend uses the delivery id as idempotency key; provider messages are mapped to stable safe codes.
 */
export function resendNotificationSender(config: AuthEmail, timeoutMs = 15000): NotificationEmailSender {
  if (config.transport === "smtp") return smtpNotificationSender(config, timeoutMs);
  const resend = new Resend(config.apiKey);
  return async ({ to, subject, text, html, idempotencyKey, attachments }) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        resend.emails.send({ from: config.from, to, subject, text, html, ...(attachments?.length ? { attachments: attachments.map(a => ({ ...a, content: a.content.toString("base64") })) } : {}) }, { idempotencyKey }),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), timeoutMs); }),
      ]);
      if (!result.error) return { status: "accepted", ...(result.data?.id ? { messageId: result.data.id } : {}) };
      const name = result.error.name;
      if (retryableEmailErrors[name]) return { status: "retrying", code: retryableEmailErrors[name] };
      if (name === "daily_quota_exceeded" || name === "monthly_quota_exceeded") return { status: "failed", code: "provider_quota_exceeded" };
      if (configurationEmailErrors.includes(name)) return { status: "failed", code: "email_configuration_invalid" };
      if ((result.error.statusCode ?? 0) >= 500) return { status: "retrying", code: "provider_unavailable" };
      return { status: "failed", code: "provider_rejected" };
    } catch (error) {
      return { status: "retrying", code: error instanceof Error && error.message === "timeout" ? "delivery_timeout" : "network_error" };
    } finally {
      clearTimeout(timer);
    }
  };
}
