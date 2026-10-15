import { emailOTP } from "better-auth/plugins";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { Resend } from "resend";

export type AuthEmail = { apiKey: string; from: string };
export function authEmailConfig(): AuthEmail | undefined {
  const apiKey = process.env.RESEND_API_KEY?.trim(), from = process.env.EMAIL_FROM?.trim();
  return apiKey && from ? { apiKey, from } : undefined;
}
export type OtpMessage = { email: string; otp: string; type: string };
export type OtpSender = (message: OtpMessage) => Promise<void>;

// Same passwordless flow as meme: Better Auth owns OTP generation, verification,
// expiry and sessions; Resend only transports the email. Never log an OTP.
export function resendOtpSender(config: AuthEmail): OtpSender {
  const resend = new Resend(config.apiKey);
  return async ({ email, otp, type }) => {
    const purpose = type === "forget-password" ? "重置密码" : type === "email-verification" ? "验证邮箱" : "登录 Evumi";
    try {
      const result = await resend.emails.send({
        from: config.from, to: email, subject: `你的 Evumi ${purpose}验证码`,
        text: `使用验证码 ${otp} ${purpose}，10 分钟内有效。如果不是你本人操作，请忽略此邮件。`,
        html: `<!doctype html><html><body style="font-family:system-ui,sans-serif;background:#fafafa;padding:32px"><div style="max-width:420px;margin:0 auto;background:#fff;border-radius:8px;padding:28px"><h1 style="font-size:20px;margin:0 0 16px">Evumi</h1><p style="color:#52525b;font-size:14px">使用下面的验证码${purpose}，10 分钟内有效。</p><div style="font-size:32px;font-weight:700;letter-spacing:8px;text-align:center;padding:16px;background:#f4f4f5;border-radius:6px">${otp}</div><p style="color:#71717a;font-size:12px;margin-top:24px">如果不是你本人操作，请忽略此邮件。</p></div></body></html>`,
      });
      if (result.error) throw new Error("Provider rejected email");
    } catch {
      // Provider errors may contain recipient/configuration details.
      throw new APIError("SERVICE_UNAVAILABLE", { message: "验证码邮件暂时发送失败，请稍后重试。" });
    }
  };
}
export function emailPlugin(allowSignup: boolean, send: OtpSender) {
  const failures = new WeakSet<Request>();
  const plugin = emailOTP({ otpLength: 6, expiresIn: 600, allowedAttempts: 5,
    storeOTP: "hashed", disableSignUp: !allowSignup,
    rateLimit: { window: 60, max: 3 },
    async sendVerificationOTP(message, ctx) {
      try { await send(message); }
      catch {
        // Better Auth intentionally swallows mail callback failures. Preserve a
        // request-local failure for our after hook so the UI never claims sent.
        if (ctx?.request) failures.add(ctx.request);
        else throw new APIError("SERVICE_UNAVAILABLE", { message: "验证码邮件暂时发送失败，请稍后重试。" });
      }
    },
  });
  return { ...plugin, hooks: { ...plugin.hooks, after: [...plugin.hooks.after, {
    matcher: () => true,
    handler: createAuthMiddleware(async ctx => {
      if (ctx.request && failures.has(ctx.request)) {
        failures.delete(ctx.request);
        throw new APIError("SERVICE_UNAVAILABLE", { message: "验证码邮件暂时发送失败，请稍后重试。" });
      }
    }),
  }] } };
}
