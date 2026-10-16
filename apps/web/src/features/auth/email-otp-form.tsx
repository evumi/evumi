import * as m from "@evumi/i18n/messages";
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
      if (result.error) { setError(result.error.status === 429 ? m.too_many_requests_please_try_71851e() : result.error.message || m.could_not_send_the_verification_e080f0()); return; }
      setStep("code"); setOtp(""); setRemaining(60);
    } catch { setError(m.email_is_temporarily_unavailable_please_e7da8e()); }
    finally { setBusy(false); }
  }
  async function verify(event: FormEvent) {
    event.preventDefault(); if (busy) return;
    setBusy(true); setError("");
    try {
      const result = await authClient.signIn.emailOtp({ email: email.trim().toLowerCase(), otp, ...(register ? { name: name.trim() } : {}) });
      if (result.error) { setError(m.the_code_is_invalid_or_8ff189()); return; }
      await onSuccess(result.data);
    } catch { setError(m.sign_in_is_temporarily_unavailable_621cb2()); }
    finally { setBusy(false); }
  }
  return <form className="mt-8 space-y-5" onSubmit={step === "email" ? send : verify}>
    {step === "email" ? <>
      {register && <div className="space-y-2"><Label htmlFor="otp-name">{m.name_50b5b1()}</Label><Input id="otp-name" autoComplete="name" className="h-12 rounded-xl" value={name} onChange={e => setName(e.target.value)} maxLength={100} required /></div>}
      <div className="space-y-2"><Label htmlFor="otp-email">{m.email_730752()}</Label><Input id="otp-email" type="email" autoComplete="email" autoFocus className="h-12 rounded-xl" placeholder="you@example.com" value={email} onChange={e => setEmail(e.target.value)} required /></div>
      <p className="text-sm leading-6 text-muted-foreground">{register ? m.verify_your_email_to_create_f2cf3d() : m.sign_in_with_an_email_e254bc()}</p>
    </> : <>
      <p className="break-words text-sm leading-6 text-muted-foreground">{m.a_verification_code_was_sent_f84eaf()} <span className="font-medium text-foreground">{email.trim()}</span>{m.valid_for_10_minutes_0b5bda()}</p>
      <div className="space-y-2"><Label htmlFor="otp-code">{m.email_verification_code_3acdd1()}</Label><Input key="code" id="otp-code" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} autoFocus className="h-12 rounded-xl text-center text-xl tracking-[0.4em]" value={otp} onChange={e => setOtp(e.target.value.replace(/\D/g, ""))} required aria-describedby={error ? "otp-error" : undefined} /></div>
    </>}
    {error && <p id="otp-error" role="alert" className="text-sm leading-6 text-destructive">{error}</p>}
    <Button type="submit" size="48" className="w-full" disabled={busy || (step === "code" ? otp.length !== 6 : remaining > 0)} aria-busy={busy} iconRight={busy ? <Loader2 className="animate-spin" /> : <ArrowRight />}>
      {busy ? m.processing_d3d211() : step === "email" ? m.send_code_4656fe() : register ? m.verify_and_create_account_675caa() : m.verify_and_sign_in_4e3453()}
    </Button>
    {step === "code" && <div className="flex justify-between gap-2"><Button type="button" variant="ghost" size="36" disabled={busy} onClick={() => { setStep("email"); setOtp(""); setError(""); }}>{m.change_email_5eb350()}</Button><Button type="button" variant="ghost" size="36" disabled={busy || remaining > 0} onClick={() => void send()}>{remaining ? m.resend_in_values_40a5c9({p0: remaining}) : m.resend_9287ac()}</Button></div>}
  </form>;
}
