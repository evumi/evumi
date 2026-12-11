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
import { Eye, EyeOff, ArrowRight, Loader2, LogIn } from "lucide-react";
import { api } from "../../lib/api";
import { EmailOtpForm } from "./email-otp-form";
import { TwoFactorChallenge } from "./two-factor-challenge";
import { invitationReturnTo } from "../../lib/auth-return";
import { SSO_PROVIDER, localPath, rememberSsoReturn, ssoErrorMessage, takeSsoReturn, type SsoConfig } from "../../lib/sso";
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
  // Single sign-on: where to go after the second factor of an SSO sign-in, the error the provider redirect left, and the opt-in to the forms under OIDC_ONLY.
  const [ssoCallback, setSsoCallback] = useState<string | undefined>(),
    [ssoError, setSsoError] = useState(""),
    [ssoBusy, setSsoBusy] = useState(false),
    [showCredentials, setShowCredentials] = useState(false);
  const [oauthSearch,setOauthSearch] = useState("");
  useEffect(() => {
    // Declared before the OAuth effect below: a second-factor return restores the signed authorization query first.
    const params = new URLSearchParams(window.location.search), code = params.get("error");
    if (params.get("sso") === "two-factor") {
      const stored = takeSsoReturn(window.sessionStorage);
      window.history.replaceState(null, "", "/login" + (stored?.search ?? ""));
      setSsoCallback(stored?.callback);
      setTwoFactor(true);
    } else if (code) {
      setSsoError(ssoErrorMessage(code) ?? "");
      params.delete("error"); params.delete("error_description");
      window.history.replaceState(null, "", window.location.pathname + (params.size ? "?" + params : ""));
    }
  }, []);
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
    queryFn: () => api<{ allowSignup: boolean; emailOtp: boolean; sso?: SsoConfig }>("/api/public-config"),
  });
  const sso = config.data?.sso ?? null, ssoOnly = !!sso?.only && !showCredentials;
  const signupDisabled = register && !config.isPending && !config.data?.allowSignup;
  async function complete(data: unknown) {
    const result = data as { redirect?: boolean; url?: string; twoFactorRedirect?: boolean } | null;
    if (result?.twoFactorRedirect) { setTwoFactor(true); setError(""); return; }
    if (result?.redirect && typeof result.url === "string") { window.location.assign(result.url); return; }
    const signedIn = await authClient.getSession();
    if (signedIn.data?.user.id) rememberDirectory(signedIn.data.user.id, undefined, false);
    client.removeQueries({ queryKey: ["site-access"] });
    await client.invalidateQueries({ queryKey: ["workspace"] });
    if (ssoCallback) { window.location.assign(ssoCallback); return; }
    if (onSuccess) onSuccess(); else await navigate({ to: returnTo || "/sites" });
  }
  async function startSso() {
    if (ssoBusy) return;
    setSsoBusy(true); setSsoError(""); setError("");
    // Back to the page the person was on (an invitation, Settings → Security, an OAuth consent step); the OAuth
    // provider resumes MCP and SDK authorization itself from the signed query on this page.
    const callback = localPath(onSuccess ? location.pathname + location.searchStr : returnTo) ?? "/sites";
    rememberSsoReturn(window.sessionStorage, { search: window.location.search, callback });
    const errorPage = (register && !onSuccess ? "/register" : "/login") + authSuffix;
    try {
      // The client redirects to the identity provider on success.
      const result = await (authClient.signIn.social as (input: object) => Promise<{ error?: { code?: string } | null }>)({ provider: SSO_PROVIDER, callbackURL: callback, newUserCallbackURL: callback, errorCallbackURL: errorPage });
      if (result.error) { setSsoError(ssoErrorMessage(result.error.code === "PROVIDER_NOT_FOUND" ? "oauth_provider_not_found" : result.error.code) ?? ""); setSsoBusy(false); }
    } catch { setSsoError(m.could_not_connect_please_try_7877d3()); setSsoBusy(false); }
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
          <TwoFactorChallenge onSuccess={complete} onRestart={() => { setTwoFactor(false); setSsoCallback(undefined); setPassword(""); setAttempt(value => value + 1); }} />
        ) : <>
        {register && (
          <p className="mt-3 text-center text-sm text-muted-foreground">
            {m.one_account_for_your_sites_eb22fd()} </p>
        )}
        {sso && !signupDisabled && <div className="mt-8">
          <Button type="button" variant="outline" size="48" className="w-full" disabled={ssoBusy} aria-busy={ssoBusy} iconLeft={ssoBusy ? <Loader2 className="animate-spin"/> : <LogIn/>} onClick={() => void startSso()}>{ssoBusy ? m.sso_redirecting() : m.sso_continue({ p0: sso.name })}</Button>
          {ssoError && <p role="alert" className="mt-3 text-sm leading-6 text-destructive">{ssoError}</p>}
          {ssoOnly && <p className="mt-4 text-center text-sm leading-6 text-muted-foreground">{m.sso_only_notice()}</p>}
          {!ssoOnly && <p aria-hidden className="mt-6 text-center text-xs text-muted-foreground">{m.sso_divider()}</p>}
        </div>}
        {!sso && ssoError && <p role="alert" className="mt-6 text-sm leading-6 text-destructive">{ssoError}</p>}
        {register && config.error ? (<div className="mt-8"><ErrorState error={config.error} retry={()=>void config.refetch()}/></div>) : signupDisabled ? (
          <div className="mt-9 space-y-5 text-center">
            <p className="text-sm leading-6 text-muted-foreground">
              {m.registration_is_disabled_on_this_25519b()} </p>
            <Button asChild className="h-11 w-full">
              <Link to="/login" search={returnTo ? {returnTo} : {}}>{m.back_to_sign_in_747b0f()}</Link>
            </Button>
          </div>
        ) : ssoOnly ? null : config.data?.emailOtp && (!passwordMode || register) ? (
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
        {sso?.only && !signupDisabled && <div className="mt-4 text-center"><Button variant="ghost" size="36" onClick={() => { setShowCredentials(value => !value); setError(""); }}>{showCredentials ? m.sso_use_sso() : m.sso_use_credentials()}</Button></div>}
        {!register && !ssoOnly && config.data?.emailOtp && <div className="mt-4 text-center"><Button variant="ghost" size="36" onClick={() => { setPasswordMode(value => !value); setError(""); }}>{passwordMode ? m.sign_in_with_an_email_ce0707() : m.sign_in_with_a_password_55cb6e()}</Button></div>}
        <p className="mt-7 text-center text-sm text-muted-foreground">
          {register ? (
            <>
              {m.already_have_an_account_9d84da()}{" "}
              <Link to={"/login" + authSuffix} className="text-primary hover:underline">
                {m.sign_in_1e2df9()} </Link>
            </>
          ) : ssoOnly ? null : config.data?.allowSignup ? (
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
