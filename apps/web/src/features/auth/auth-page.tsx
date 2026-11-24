import { rememberDirectory } from "../../lib/team-sites";
import { LanguageSwitcher } from "../../components/language-menu";
import * as m from "@evumi/i18n/messages";
import { useEffect, useState, type FormEvent } from "react";
import { Link, useLocation, useNavigate } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { authClient } from "@evumi/auth/client";
import { Button } from "@evumi/ui/components/button";
import { ErrorState } from "@evumi/ui";
import { Input } from "@evumi/ui/components/input";
import { Label } from "@evumi/ui/components/label";
import { Eye, EyeOff, ArrowRight, Loader2 } from "lucide-react";
import { api } from "../../lib/api";
import { EmailOtpForm } from "./email-otp-form";
import { TwoFactorChallenge } from "./two-factor-challenge";
import { invitationReturnTo } from "../../lib/auth-return";
import { EvumiBrand } from "../../components/evumi-brand";
export function AuthPage({
  mode = "login",
  onSuccess,
}: {
  mode?: "login" | "register";
  onSuccess?: () => void;
}) {
  const [email, setEmail] = useState(""),
    [password, setPassword] = useState(""),
    [name, setName] = useState(""),
    [visible, setVisible] = useState(false),
    [passwordMode, setPasswordMode] = useState(false),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    // Set after a correct password or email code when the account requires a second factor.
    [twoFactor, setTwoFactor] = useState(false),
    [attempt, setAttempt] = useState(0);
  const [oauthSearch,setOauthSearch] = useState("");
  useEffect(()=>{if(window.location.search.includes("client_id="))setOauthSearch(window.location.search);},[]);
  const location = useLocation();
  const returnTo = invitationReturnTo(location.pathname, location.searchStr);
  const authSearch = new URLSearchParams(oauthSearch);
  if (returnTo) authSearch.set("returnTo", returnTo);
  const authSuffix = authSearch.size ? "?" + authSearch.toString() : "";
  const navigate = useNavigate(),
    client = useQueryClient(),
    register = mode === "register";
  const config = useQuery({
    queryKey: ["public-config"],
    queryFn: () => api<{ allowSignup: boolean; emailOtp: boolean }>("/api/public-config"),
  });
  async function complete(data: unknown) {
    const result = data as { redirect?: boolean; url?: string; twoFactorRedirect?: boolean } | null;
    if (result?.twoFactorRedirect) { setTwoFactor(true); setError(""); return; }
    if (result?.redirect && typeof result.url === "string") { window.location.assign(result.url); return; }
    const signedIn = await authClient.getSession();
    if (signedIn.data?.user.id) rememberDirectory(signedIn.data.user.id, undefined, false);
    client.removeQueries({ queryKey: ["site-access"] });
    await client.invalidateQueries({ queryKey: ["workspace"] });
    if (onSuccess) onSuccess(); else await navigate({ to: returnTo || "/sites" });
  }
  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      const result = register
        ? await authClient.signUp.email({ name, email, password })
        : await authClient.signIn.email({ email, password });
      if (result.error) {
        setError(
          result.error.code === "INVALID_EMAIL_OR_PASSWORD"
            ? m.incorrect_email_or_password_please_aa0777()
            : result.error.code === "USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL"
              ? m.this_email_is_already_registered_dd8972()
              : result.error.message || m.something_went_wrong_please_try_825cfa(),
        );
      } else {
        await complete(result.data);
      }
    } catch {
      setError(m.could_not_connect_please_try_7877d3());
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="auth-surface px-5 pb-12 pt-14 sm:pt-[12vh]">
      <main className="mx-auto w-full max-w-[360px]"><div className="absolute right-4 top-4"><LanguageSwitcher/></div>
        <Link
          to="/sites"
          aria-label={m.evumi_home_9ce187()}
          className="mx-auto flex w-fit items-center gap-2 text-2xl font-semibold tracking-tight"
        >
          <EvumiBrand large />
        </Link>
        <h1 className="mt-9 text-center text-2xl font-semibold tracking-tight">
          {twoFactor ? m.two_factor_title() : register ? m.create_your_account_33bbd0() : m.sign_in_to_your_account_d5abfe()}
        </h1>
        {twoFactor ? (
          <TwoFactorChallenge onSuccess={complete} onRestart={() => { setTwoFactor(false); setPassword(""); setAttempt(value => value + 1); }} />
        ) : <>
        {register && (
          <p className="mt-3 text-center text-sm text-muted-foreground">
            {m.one_account_for_your_sites_eb22fd()} </p>
        )}
        {register && config.error ? (<div className="mt-8"><ErrorState error={config.error} retry={()=>void config.refetch()}/></div>) : register && !config.isPending && !config.data?.allowSignup ? (
          <div className="mt-9 space-y-5 text-center">
            <p className="text-sm leading-6 text-muted-foreground">
              {m.registration_is_disabled_on_this_25519b()} </p>
            <Button asChild className="h-11 w-full">
              <Link to="/login" search={returnTo ? {returnTo} : {}}>{m.back_to_sign_in_747b0f()}</Link>
            </Button>
          </div>
        ) : config.data?.emailOtp && (!passwordMode || register) ? (
          <EmailOtpForm key={attempt} register={register} onSuccess={complete} />
        ) : (
          <form className="mt-8 space-y-5" onSubmit={submit}>
            {register && (
              <div className="space-y-2">
                <Label htmlFor="auth-name">{m.name_50b5b1()}</Label>
                <Input
                  autoFocus
                  id="auth-name"
                  autoComplete="name"
                  placeholder={m.your_name_61373f()}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  required
                  maxLength={100}
                  className="h-12 rounded-xl"
                />
              </div>
            )}
            <div className="space-y-2">
              <Label htmlFor="auth-email">{m.email_730752()}</Label>
              <Input
                autoFocus={!register}
                id="auth-email"
                type="email"
                autoComplete="username"
                placeholder="you@example.com"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
                className="h-12 rounded-xl"
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="auth-password">{m.password_a621ab()}</Label>
              <div className="relative">
                <Input
                  id="auth-password"
                  type={visible ? "text" : "password"}
                  autoComplete={register ? "new-password" : "current-password"}
                  minLength={register ? 12 : undefined}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  required
                  className="h-12 rounded-xl pr-12"
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="absolute right-0.5 top-0.5 size-11 text-muted-foreground"
                  aria-label={visible ? m.hide_password_dd1d07() : m.show_password_ffe21a()}
                  aria-pressed={visible}
                  onClick={() => setVisible((v) => !v)}
                >
                  {visible ? (
                    <EyeOff className="size-4" />
                  ) : (
                    <Eye className="size-4" />
                  )}
                </Button>
              </div>
              {register && (
                <p className="text-xs text-muted-foreground">{m.at_least_12_characters_50a65a()}</p>
              )}
            </div>
            {error && (
              <p role="alert" className="text-sm leading-6 text-destructive">
                {error}
              </p>
            )}
            <Button
              type="submit"
              size="48"
              className="mt-2 w-full"
              aria-busy={busy}
              iconRight={busy ? <Loader2 className="animate-spin"/> : <ArrowRight/>}
              disabled={busy || (register && !config.data?.allowSignup)}
            >
              {busy
                ? register
                  ? m.creating_7c0305()
                  : m.signing_in_d8712b()
                : register
                  ? m.create_account_733dee()
                  : m.sign_in_1e2df9()}
            </Button>
          </form>
        )}
        {!register && config.data?.emailOtp && <div className="mt-4 text-center"><Button variant="ghost" size="36" onClick={() => { setPasswordMode(value => !value); setError(""); }}>{passwordMode ? m.sign_in_with_an_email_ce0707() : m.sign_in_with_a_password_55cb6e()}</Button></div>}
        <p className="mt-7 text-center text-sm text-muted-foreground">
          {register ? (
            <>
              {m.already_have_an_account_9d84da()}{" "}
              <Link to={"/login" + authSuffix} className="text-primary hover:underline">
                {m.sign_in_1e2df9()} </Link>
            </>
          ) : config.data?.allowSignup ? (
            <>
              {m.new_here_9ca9ea()}{" "}
              <Link to={"/register" + authSuffix} className="text-primary hover:underline">
                {m.create_account_733dee()} </Link>
            </>
          ) : (
            <>{m.accounts_are_managed_by_this_7a5fc3()}</>
          )}
        </p>
        </>}
      </main>
    </div>
  );
}
