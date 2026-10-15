import { useEffect, useState, type FormEvent } from "react";
import { authClient } from "@evumi/auth/client";
import { Button } from "@evumi/ui/components/button";
import { Input } from "@evumi/ui/components/input";
import { Label } from "@evumi/ui/components/label";
import { ArrowRight, Loader2 } from "lucide-react";

export function EmailOtpForm({ register, onSuccess }: { register: boolean; onSuccess: (data: unknown) => Promise<void> }) {
  const [email, setEmail] = useState(""), [name, setName] = useState(""), [otp, setOtp] = useState("");
  const [step, setStep] = useState<"email" | "code">("email"), [busy, setBusy] = useState(false), [error, setError] = useState("");
  const [remaining, setRemaining] = useState(0);
  useEffect(() => { if (!remaining) return; const timer = setTimeout(() => setRemaining(remaining - 1), 1000); return () => clearTimeout(timer); }, [remaining]);
  async function send(event?: FormEvent) {
    event?.preventDefault(); if (busy || remaining) return;
    setBusy(true); setError("");
    try {
      const result = await authClient.emailOtp.sendVerificationOtp({ email: email.trim().toLowerCase(), type: "sign-in" });
      if (result.error) { setError(result.error.status === 429 ? "发送过于频繁，请稍后重试。" : result.error.message || "验证码发送失败，请重试。"); return; }
      setStep("code"); setOtp(""); setRemaining(60);
    } catch { setError("暂时无法发送邮件，请稍后重试。"); }
    finally { setBusy(false); }
  }
  async function verify(event: FormEvent) {
    event.preventDefault(); if (busy) return;
    setBusy(true); setError("");
    try {
      const result = await authClient.signIn.emailOtp({ email: email.trim().toLowerCase(), otp, ...(register ? { name: name.trim() } : {}) });
      if (result.error) { setError("验证码错误或已过期，请检查后重试。"); return; }
      await onSuccess(result.data);
    } catch { setError("暂时无法登录，请稍后重试。"); }
    finally { setBusy(false); }
  }
  return <form className="mt-8 space-y-5" onSubmit={step === "email" ? send : verify}>
    {step === "email" ? <>
      {register && <div className="space-y-2"><Label htmlFor="otp-name">姓名</Label><Input id="otp-name" autoComplete="name" className="h-12 rounded-xl" value={name} onChange={e => setName(e.target.value)} maxLength={100} required /></div>}
      <div className="space-y-2"><Label htmlFor="otp-email">邮箱</Label><Input id="otp-email" type="email" autoComplete="email" autoFocus className="h-12 rounded-xl" placeholder="you@example.com" value={email} onChange={e => setEmail(e.target.value)} required /></div>
      <p className="text-sm leading-6 text-muted-foreground">{register ? "验证邮箱后即可创建账户，无需设置密码。" : "通过邮件验证码登录，无需输入密码。"}</p>
    </> : <>
      <p className="break-words text-sm leading-6 text-muted-foreground">验证码已发送至 <span className="font-medium text-foreground">{email.trim()}</span>，10 分钟内有效。</p>
      <div className="space-y-2"><Label htmlFor="otp-code">邮箱验证码</Label><Input key="code" id="otp-code" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} autoFocus className="h-12 rounded-xl text-center text-xl tracking-[0.4em]" value={otp} onChange={e => setOtp(e.target.value.replace(/\D/g, ""))} required aria-describedby={error ? "otp-error" : undefined} /></div>
    </>}
    {error && <p id="otp-error" role="alert" className="text-sm leading-6 text-destructive">{error}</p>}
    <Button type="submit" size="48" className="w-full" disabled={busy || (step === "code" ? otp.length !== 6 : remaining > 0)} aria-busy={busy} iconRight={busy ? <Loader2 className="animate-spin" /> : <ArrowRight />}>
      {busy ? "处理中…" : step === "email" ? "发送验证码" : register ? "验证并创建账户" : "验证并登录"}
    </Button>
    {step === "code" && <div className="flex justify-between gap-2"><Button type="button" variant="ghost" size="36" disabled={busy} onClick={() => { setStep("email"); setOtp(""); setError(""); }}>更换邮箱</Button><Button type="button" variant="ghost" size="36" disabled={busy || remaining > 0} onClick={() => void send()}>{remaining ? `${remaining} 秒后重新发送` : "重新发送"}</Button></div>}
  </form>;
}
