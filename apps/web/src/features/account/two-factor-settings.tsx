import { getLocale } from "@evumi/i18n";
import * as m from "@evumi/i18n/messages";
import { useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Copy, Download, LoaderCircle, LogIn, ShieldCheck } from "lucide-react";
import { authClient } from "@evumi/auth/client";
import { Button } from "@evumi/ui/components/button";
import { Input } from "@evumi/ui/components/input";
import { Label } from "@evumi/ui/components/label";
import { Skeleton } from "@evumi/ui/components/skeleton";
import { toast } from "@evumi/ui/components/sonner";
import { ErrorState } from "@evumi/ui";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@evumi/ui/components/dialog";
import { api } from "../../lib/api";
import { copyText } from "../../lib/feedback";
import type { Me } from "../../lib/session";
import { QrCode } from "./qr-code";
import { SettingsSection, unwrap } from "./settings-shared";

/** Must match TWO_FACTOR_REAUTH_WINDOW_MS on the server. */
const REAUTH_WINDOW_MS = 10 * 60_000;
type Action = "enable" | "disable" | "regenerate";
type Step = "identify" | "reauth" | "scan" | "codes";
type Failure = { code?: string; status?: number; message?: string } | null;

function failure(error: Failure) {
  if (error?.code === "TWO_FACTOR_REAUTH_REQUIRED") return "reauth" as const;
  if (error?.code === "INVALID_PASSWORD") return m.two_factor_error_password();
  if (error?.code === "INVALID_CODE") return m.two_factor_error_invalid_code();
  if (error?.status === 429) return m.two_factor_error_rate_limited();
  return m.two_factor_error_generic();
}

/** Settings → Security: enroll an authenticator, keep backup codes current, or turn 2FA off. */
export function TwoFactorSettings({ me }: { me: Me }) {
  const session = authClient.useSession();
  const accounts = useQuery({ queryKey: ["auth-accounts", me.user.id], queryFn: async () => unwrap(await authClient.listAccounts()) });
  // Teams that refuse this account without two-factor authentication; named before it is turned off.
  const requiring = useQuery({ queryKey: ["two-factor-teams", me.user.id], retry: false, queryFn: () => api<{ teams: { id: string; name: string }[] }>("/api/account/two-factor-teams") });
  const [action, setAction] = useState<Action | null>(null), [startAt, setStartAt] = useState(0);
  const enabled = !!(session.data?.user as { twoFactorEnabled?: boolean | null } | undefined)?.twoFactorEnabled;
  const hasPassword = !!accounts.data?.some(account => account.providerId === "credential");
  const signedInAt = session.data ? new Date(session.data.session.createdAt).getTime() : 0;
  const open = (next: Action) => { setStartAt(Date.now()); setAction(next); };
  const [forgetting, setForgetting] = useState(false);
  async function forgetDevices() {
    if (forgetting) return;
    setForgetting(true);
    try {
      const result = await authClient.$fetch("/two-factor/forget-trusted-devices", { method: "POST" });
      if (result.error) toast.error(m.two_factor_error_generic()); else toast.success(m.two_factor_devices_forgotten_toast());
    } catch { toast.error(m.could_not_connect_please_try_7877d3()); }
    finally { setForgetting(false); }
  }
  return <SettingsSection id="two-factor" title={m.two_factor_title()} description={m.two_factor_description()}>
    {accounts.isPending || !session.data ? <Skeleton className="h-16 w-full max-w-lg"/> : accounts.error ? <ErrorState error={accounts.error} retry={() => void accounts.refetch()}/> : <>
      <div className="flex flex-col gap-5 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 max-w-lg">
          <p className="flex items-center gap-2 text-sm font-medium"><span aria-hidden className={`size-2 shrink-0 rounded-full ${enabled ? "bg-success" : "bg-muted-foreground/50"}`}/>{enabled ? m.two_factor_status_enabled() : m.two_factor_status_disabled()}</p>
          <p className="mt-2 text-sm leading-6 text-muted-foreground">{enabled ? m.two_factor_enabled_summary() : m.two_factor_disabled_summary()}</p>
          {enabled && <p className="mt-2 text-sm leading-6 text-muted-foreground">{m.two_factor_trusted_devices_summary()}</p>}
        </div>
        <div className="flex flex-wrap gap-2">
          {enabled ? <>
            <Button variant="outline" onClick={() => open("regenerate")}>{m.two_factor_regenerate()}</Button>
            <Button variant="outline" disabled={forgetting} aria-busy={forgetting} iconLeft={forgetting ? <LoaderCircle className="animate-spin"/> : undefined} onClick={() => void forgetDevices()}>{m.two_factor_forget_devices()}</Button>
            <Button variant="outline" className="text-destructive hover:text-destructive" onClick={() => open("disable")}>{m.two_factor_disable()}</Button>
          </> : <Button iconLeft={<ShieldCheck/>} onClick={() => open("enable")}>{m.two_factor_enable()}</Button>}
        </div>
      </div>
      {action && <TwoFactorDialog key={startAt} action={action} email={me.user.email} hasPassword={hasPassword} requiringTeams={requiring.data?.teams ?? []}
        recent={startAt - signedInAt < REAUTH_WINDOW_MS} onClose={() => setAction(null)}/>}
    </>}
  </SettingsSection>;
}

function TwoFactorDialog({ action, email, hasPassword, recent, requiringTeams, onClose }: { action: Action; email: string; hasPassword: boolean; recent: boolean; requiringTeams: { id: string; name: string }[]; onClose: () => void }) {
  const client = useQueryClient();
  // Enabling or disabling changes which teams a two-factor requirement lets this account into.
  const refreshTeams = () => Promise.all([
    client.invalidateQueries({ queryKey: ["workspace"] }),
    client.invalidateQueries({ queryKey: ["site-access"] }),
  ]);
  const [step, setStep] = useState<Step>(hasPassword || recent ? "identify" : "reauth");
  const [password, setPassword] = useState(""), [code, setCode] = useState("");
  const [totpURI, setTotpURI] = useState(""), [codes, setCodes] = useState<string[]>([]);
  const [pending, setPending] = useState(false), [error, setError] = useState("");
  const fail = (result: Failure) => { const outcome = failure(result); if (outcome === "reauth") { setStep("reauth"); setError(""); } else setError(outcome); };
  const credentials = hasPassword ? { password } : {};

  async function identify(event: FormEvent) {
    event.preventDefault();
    if (pending) return;
    setPending(true); setError("");
    try {
      if (action === "enable") {
        const result = await authClient.twoFactor.enable(credentials);
        if (result.error || !result.data || !("totpURI" in result.data) || !result.data.totpURI) return fail(result.error);
        setTotpURI(result.data.totpURI); setCodes(result.data.backupCodes ?? []); setStep("scan");
      } else if (action === "regenerate") {
        const result = await authClient.twoFactor.generateBackupCodes(credentials);
        if (result.error) return fail(result.error);
        setCodes(result.data.backupCodes); setStep("codes");
        toast.success(m.two_factor_regenerated_toast());
      } else {
        const result = await authClient.twoFactor.disable(credentials);
        if (result.error) return fail(result.error);
        toast.success(m.two_factor_disabled_toast());
        void refreshTeams();
        onClose();
      }
    } catch { setError(m.could_not_connect_please_try_7877d3()); }
    finally { setPending(false); }
  }
  async function confirm(event: FormEvent) {
    event.preventDefault();
    if (pending) return;
    setPending(true); setError("");
    try {
      const result = await authClient.twoFactor.verifyTotp({ code });
      if (result.error) { setCode(""); return fail(result.error); }
      // Backup codes are revealed only once the authenticator has proven it works.
      setStep("codes");
      toast.success(m.two_factor_enabled_toast());
      void refreshTeams();
    } catch { setError(m.could_not_connect_please_try_7877d3()); }
    finally { setPending(false); }
  }
  async function signInAgain() {
    setPending(true);
    try { await authClient.signOut(); } finally { window.location.assign("/login?returnTo=" + encodeURIComponent("/settings/security")); }
  }

  const title = step === "reauth" ? m.two_factor_reauth_title() : step === "scan" ? m.two_factor_scan_title() : step === "codes" ? m.two_factor_backup_title()
    : action === "disable" ? m.two_factor_disable_title() : action === "regenerate" ? m.two_factor_regenerate_title() : m.two_factor_title();
  const description = step === "reauth" ? m.two_factor_reauth_description() : step === "scan" ? m.two_factor_scan_description() : step === "codes" ? m.two_factor_backup_description()
    : action === "disable" ? m.two_factor_disable_description() : action === "regenerate" ? m.two_factor_regenerate_description() : m.two_factor_description();
  const busyIcon = pending ? <LoaderCircle className="animate-spin"/> : undefined;
  const errorText = error && <p role="alert" id="two-factor-dialog-error" className="text-sm text-destructive">{error}</p>;

  return <Dialog open onOpenChange={value => { if (!value && !pending) onClose(); }}>
    <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto">
      <DialogHeader><DialogTitle>{title}</DialogTitle><DialogDescription>{description}</DialogDescription></DialogHeader>
      {step === "reauth" ? <DialogFooter>
        <Button variant="outline" disabled={pending} onClick={onClose}>{m.cancel_2cd0f3()}</Button>
        <Button disabled={pending} aria-busy={pending} iconLeft={busyIcon ?? <LogIn/>} onClick={() => void signInAgain()}>{m.two_factor_reauth_action()}</Button>
      </DialogFooter> : step === "identify" ? <form onSubmit={identify} className="space-y-5">
        {hasPassword ? <div className="space-y-2">
          <Label htmlFor="two-factor-password">{m.current_password_a114cf()}</Label>
          <Input id="two-factor-password" type="password" autoComplete="current-password" autoFocus required value={password} onChange={e => setPassword(e.target.value)} disabled={pending} aria-invalid={!!error} aria-describedby={error ? "two-factor-dialog-error" : undefined}/>
          <p className="text-xs leading-5 text-muted-foreground">{m.two_factor_password_prompt()}</p>
        </div> : <p className="text-sm leading-6 text-muted-foreground">{m.two_factor_recent_sign_in()}</p>}
        {action === "disable" && requiringTeams.length > 0 && <p className="break-words text-sm leading-6 text-destructive">{m.team_two_factor_disable_warning({ teams: requiringTeams.map(team => team.name).join(", ") })}</p>}
        {errorText}
        <DialogFooter>
          <Button type="button" variant="outline" disabled={pending} onClick={onClose}>{m.cancel_2cd0f3()}</Button>
          <Button type="submit" variant={action === "disable" ? "destructive" : "default"} disabled={pending || (hasPassword && !password)} aria-busy={pending} iconLeft={busyIcon}>
            {action === "disable" ? m.two_factor_disable() : action === "regenerate" ? m.two_factor_regenerate() : m.two_factor_continue()}
          </Button>
        </DialogFooter>
      </form> : step === "scan" ? <form onSubmit={confirm} className="space-y-5">
        <Enrollment totpURI={totpURI}/>
        <p className="text-xs leading-5 text-muted-foreground">{m.two_factor_enable_signs_out_others()}</p>
        <div className="space-y-2">
          <Label htmlFor="two-factor-confirm-code">{m.two_factor_code_label()}</Label>
          <Input id="two-factor-confirm-code" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} required className="text-center text-lg tracking-[0.4em]" value={code} onChange={e => setCode(e.target.value.replace(/\D/g, ""))} disabled={pending} aria-invalid={!!error} aria-describedby={error ? "two-factor-dialog-error" : undefined}/>
        </div>
        {errorText}
        <DialogFooter>
          <Button type="button" variant="outline" disabled={pending} onClick={onClose}>{m.cancel_2cd0f3()}</Button>
          <Button type="submit" disabled={pending || code.length !== 6} aria-busy={pending} iconLeft={busyIcon}>{m.two_factor_confirm()}</Button>
        </DialogFooter>
      </form> : <BackupCodes codes={codes} email={email} onDone={onClose}/>}
    </DialogContent>
  </Dialog>;
}

function Enrollment({ totpURI }: { totpURI: string }) {
  const secret = new URL(totpURI).searchParams.get("secret") || "";
  return <div className="flex flex-col items-center gap-4 sm:flex-row sm:items-start">
    <QrCode value={totpURI} label={m.two_factor_qr_label()} className="size-44 shrink-0 rounded-md border border-border"/>
    <div className="w-full min-w-0 space-y-2">
      <p className="text-sm font-medium">{m.two_factor_setup_key()}</p>
      <code className="block break-all rounded-md bg-muted/60 px-3 py-2 font-mono text-sm leading-6">{secret.match(/.{1,4}/g)?.join(" ")}</code>
      <Button type="button" variant="outline" size="36" iconLeft={<Copy/>} onClick={() => void copyText(secret, m.two_factor_key_copied()).catch(() => {})}>{m.two_factor_copy_key()}</Button>
    </div>
  </div>;
}

function BackupCodes({ codes, email, onDone }: { codes: string[]; email: string; onDone: () => void }) {
  const [copied, setCopied] = useState(false);
  function download() {
    const text = [m.two_factor_download_heading({ email }), m.two_factor_download_note({ date: new Date().toLocaleString(getLocale()) }), "", ...codes, ""].join("\n");
    const url = URL.createObjectURL(new Blob([text], { type: "text/plain;charset=utf-8" }));
    const link = Object.assign(document.createElement("a"), { href: url, download: "evumi-backup-codes.txt" });
    document.body.append(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }
  return <div className="space-y-5">
    <ol aria-label={m.two_factor_backup_codes_label()} className="grid grid-cols-2 gap-x-4 gap-y-2 rounded-md bg-muted/60 p-4 font-mono text-sm">
      {codes.map(code => <li key={code} className="select-all text-center">{code}</li>)}
    </ol>
    <div className="flex flex-wrap gap-2">
      <Button type="button" variant="outline" iconLeft={copied ? <Check/> : <Copy/>} onClick={async () => { try { await copyText(codes.join("\n"), m.two_factor_codes_copied()); setCopied(true); } catch { /* copyText reports the failure */ } }}>{m.two_factor_copy_codes()}</Button>
      <Button type="button" variant="outline" iconLeft={<Download/>} onClick={download}>{m.two_factor_download_codes()}</Button>
    </div>
    <DialogFooter><Button type="button" onClick={onDone}>{m.two_factor_saved_codes()}</Button></DialogFooter>
  </div>;
}
