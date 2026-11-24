import { emailOTP } from "better-auth/plugins";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { checkEmailQuota, consumeEmailQuota, EMAIL_DAILY_LIMIT_MESSAGE, type ControlDatabase } from "@evumi/db";
import { Resend } from "resend";
import { otpEmail, invitationEmail, twoFactorLockoutEmail, type OtpMessage, type InvitationMessage, type TwoFactorLockoutMessage } from './email-templates';
export type { OtpMessage, InvitationMessage, TwoFactorLockoutMessage } from './email-templates';

export type AuthEmail = { apiKey: string; from: string };
export function authEmailConfig(): AuthEmail | undefined {
  const apiKey = process.env.RESEND_API_KEY?.trim(), from = process.env.EMAIL_FROM?.trim();
  return apiKey && from ? { apiKey, from } : undefined;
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

// Same passwordless flow as meme: Better Auth owns OTP generation, verification,
// expiry and sessions; Resend only transports the email. Never log an OTP.
export function resendOtpSender(config: AuthEmail): OtpSender {
  return resendSender(config, otpEmail, 'Verification email could not be sent. Please try again.');
}
export function resendInvitationSender(config: AuthEmail): InvitationSender {
  return resendSender(config, invitationEmail, 'Invitation email could not be sent. Please retry or copy the invitation link.');
}
/**
 * Not routed through the per-recipient daily quota: that quota also gates sign-in codes, and an
 * attacker holding the password could spend it with lockouts. Lockout escalation bounds these mails.
 */
export function resendTwoFactorLockoutSender(config: AuthEmail): TwoFactorLockoutSender {
  return resendSender(config, twoFactorLockoutEmail, 'Security email could not be sent.');
}
function resendSender<T extends { email: string }>(config: AuthEmail, template: (message: T) => { subject: string; text: string; html: string }, error: string) {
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
/**
 * Notification mail through the deployment's Resend account. The delivery id is the
 * idempotency key, so a timeout or lost response can be retried without a duplicate.
 * Provider messages may echo recipients; only stable codes leave this function.
 */
export function resendNotificationSender(config: AuthEmail, timeoutMs = 15000): NotificationEmailSender {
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
