import * as m from "@evumi/i18n/messages";
import { useState, type FormEvent } from "react";
import { authClient } from "@evumi/auth/client";
import { Button } from "@evumi/ui/components/button";
import { Checkbox } from "@evumi/ui/components/checkbox";
import { Input } from "@evumi/ui/components/input";
import { Label } from "@evumi/ui/components/label";
import { ArrowRight, Loader2 } from "lucide-react";

type Failure = { code?: string; status?: number; message?: string } | null | undefined;
/** Errors from the twoFactor plugin's verification endpoints; restart means the challenge is gone. */
export function twoFactorFailure(error: Failure, backup = false): { message: string; restart?: boolean } {
  if (error?.status === 429 && error.code !== "ACCOUNT_TEMPORARILY_LOCKED") return { message: m.two_factor_error_rate_limited() };
  switch (error?.code) {
    case "INVALID_CODE": return { message: m.two_factor_error_invalid_code() };
    case "INVALID_BACKUP_CODE": return { message: m.two_factor_error_invalid_backup_code() };
    case "ACCOUNT_TEMPORARILY_LOCKED": return { message: m.two_factor_error_locked() };
    case "TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE": return { message: m.two_factor_error_too_many_attempts(), restart: true };
    case "INVALID_TWO_FACTOR_COOKIE": return { message: m.two_factor_error_expired(), restart: true };
  }
  return { message: backup ? m.two_factor_error_invalid_backup_code() : m.sign_in_is_temporarily_unavailable_621cb2() };
}
/** Backup codes are shown as XXXXX-XXXXX; accept them typed without the hyphen too. */
export function normalizeBackupCode(value: string) {
  const compact = value.replace(/[\s-]/g, "");
  return compact.length === 10 ? `${compact.slice(0, 5)}-${compact.slice(5)}` : value.trim();
}

/** Second sign-in step after a password or email code, while no session exists yet. */
export function TwoFactorChallenge({ onSuccess, onRestart }: { onSuccess: (data: unknown) => Promise<void>; onRestart: () => void }) {
  const [backup, setBackup] = useState(false), [code, setCode] = useState(""), [trust, setTrust] = useState(false);
  const [busy, setBusy] = useState(false), [error, setError] = useState(""), [restart, setRestart] = useState(false);
  async function verify(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true); setError("");
    try {
      const result = backup
        ? await authClient.twoFactor.verifyBackupCode({ code: normalizeBackupCode(code), trustDevice: trust })
        : await authClient.twoFactor.verifyTotp({ code, trustDevice: trust });
      if (result.error) {
        const failure = twoFactorFailure(result.error, backup);
        setError(failure.message); setRestart(!!failure.restart); setCode("");
        return;
      }
      await onSuccess(result.data);
    } catch { setError(m.could_not_connect_please_try_7877d3()); }
    finally { setBusy(false); }
  }
  const ready = backup ? code.replace(/[\s-]/g, "").length === 10 : code.length === 6;
  return <form className="mt-8 space-y-5" onSubmit={verify}>
    <p className="text-sm leading-6 text-muted-foreground">{backup ? m.two_factor_backup_challenge_description() : m.two_factor_challenge_description()}</p>
    <div className="space-y-2">
      <Label htmlFor="two-factor-code">{backup ? m.two_factor_backup_code_label() : m.two_factor_code_label()}</Label>
      {backup
        ? <Input key="backup" id="two-factor-code" autoFocus autoComplete="off" autoCapitalize="none" spellCheck={false} maxLength={11} className="h-12 rounded-xl text-center font-mono text-lg tracking-[0.15em]" placeholder="XXXXX-XXXXX" value={code} onChange={e => setCode(e.target.value.replace(/[^a-zA-Z0-9-]/g, ""))} required disabled={busy || restart} aria-invalid={!!error} aria-describedby={error ? "two-factor-error" : undefined}/>
        : <Input key="totp" id="two-factor-code" autoFocus inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} className="h-12 rounded-xl text-center text-xl tracking-[0.4em]" value={code} onChange={e => setCode(e.target.value.replace(/\D/g, ""))} required disabled={busy || restart} aria-invalid={!!error} aria-describedby={error ? "two-factor-error" : undefined}/>}
    </div>
    <label className="flex cursor-pointer items-start gap-3 text-sm leading-6">
      <Checkbox className="mt-1" checked={trust} onCheckedChange={value => setTrust(value === true)} disabled={busy || restart} aria-describedby="two-factor-trust-hint"/>
      <span className="min-w-0"><span className="font-medium">{m.two_factor_trust_device()}</span><span id="two-factor-trust-hint" className="block text-xs leading-5 text-muted-foreground">{m.two_factor_trust_device_hint()}</span></span>
    </label>
    {error && <p id="two-factor-error" role="alert" className="text-sm leading-6 text-destructive">{error}</p>}
    {restart
      ? <Button type="button" size="48" className="w-full" onClick={onRestart}>{m.back_to_sign_in_747b0f()}</Button>
      : <Button type="submit" size="48" className="w-full" disabled={busy || !ready} aria-busy={busy} iconRight={busy ? <Loader2 className="animate-spin"/> : <ArrowRight/>}>{busy ? m.two_factor_verifying() : m.two_factor_verify()}</Button>}
    {!restart && <div className="flex flex-wrap justify-between gap-2">
      <Button type="button" variant="ghost" size="36" disabled={busy} onClick={() => { setBackup(value => !value); setCode(""); setError(""); }}>{backup ? m.two_factor_use_authenticator() : m.two_factor_use_backup_code()}</Button>
      <Button type="button" variant="ghost" size="36" disabled={busy} onClick={onRestart}>{m.back_to_sign_in_747b0f()}</Button>
    </div>}
    {backup && <p className="text-xs leading-5 text-muted-foreground">{m.two_factor_lost_device()}</p>}
  </form>;
}
