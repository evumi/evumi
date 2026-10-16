import { emailOTP } from "better-auth/plugins";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { checkEmailQuota, consumeEmailQuota, EMAIL_DAILY_LIMIT_MESSAGE, type ControlDatabase } from "@evumi/db";
import { Resend } from "resend";
import { otpEmail, invitationEmail, type OtpMessage, type InvitationMessage } from './email-templates';
export type { OtpMessage, InvitationMessage } from './email-templates';

export type AuthEmail = { apiKey: string; from: string };
export function authEmailConfig(): AuthEmail | undefined {
  const apiKey = process.env.RESEND_API_KEY?.trim(), from = process.env.EMAIL_FROM?.trim();
  return apiKey && from ? { apiKey, from } : undefined;
}
export type OtpSender = (message: OtpMessage) => Promise<void>;
export type InvitationSender = (message: InvitationMessage) => Promise<void>;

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
