import * as m from "@evumi/i18n/messages";
import { useQuery } from "@tanstack/react-query";
import { authClient } from "@evumi/auth/client";
import { ErrorState } from "@evumi/ui";
import { Skeleton } from "@evumi/ui/components/skeleton";
import { api } from "../../lib/api";
import type { Me } from "../../lib/session";
import type { SsoConfig } from "../../lib/sso";
import { SettingsSection, unwrap } from "./settings-shared";

/** Public configuration shared with the sign-in page (same query key). */
export function usePublicConfig() {
  return useQuery({ queryKey: ["public-config"], queryFn: () => api<{ allowSignup: boolean; emailOtp: boolean; sso?: SsoConfig }>("/api/public-config") });
}

/** Settings → Security: which ways this account can sign in. */
export function SignInMethods({ me }: { me: Me }) {
  const config = usePublicConfig();
  const accounts = useQuery({ queryKey: ["auth-accounts", me.user.id], queryFn: async () => unwrap(await authClient.listAccounts()) });
  const sso = config.data?.sso ?? null;
  const linked = (provider: string) => !!accounts.data?.some(account => account.providerId === provider);
  const rows: { key: string; label: string; status: string; active: boolean }[] = [];
  if (sso) rows.push({ key: "sso", label: m.sso_method_sso({ p0: sso.name }), status: linked("oidc") ? m.sso_status_connected() : m.sso_status_not_connected(), active: linked("oidc") });
  if (!sso?.only) {
    rows.push({ key: "password", label: m.sso_method_password(), status: linked("credential") ? m.sso_status_set() : m.sso_status_not_set(), active: linked("credential") });
    if (config.data?.emailOtp) rows.push({ key: "email", label: m.sso_method_email_code(), status: m.sso_status_available(), active: true });
  }
  // Nothing to explain on an installation without single sign-on: the password section below is the whole story.
  if (config.isSuccess && !sso) return null;
  return <SettingsSection id="sign-in-methods" title={m.sso_methods_title()} description={m.sso_methods_description()}>
    {config.error ? <ErrorState error={config.error} retry={() => void config.refetch()}/> : accounts.error ? <ErrorState error={accounts.error} retry={() => void accounts.refetch()}/> : config.isPending || accounts.isPending ? <Skeleton className="h-16 w-full max-w-lg"/> : <>
      <ul className="max-w-lg divide-y divide-border text-sm">
        {rows.map(row => <li key={row.key} className="flex min-h-11 items-center justify-between gap-4 py-2">
          <span className="min-w-0 break-words">{row.label}</span>
          <span className="flex shrink-0 items-center gap-2 text-muted-foreground"><span aria-hidden className={`size-2 rounded-full ${row.active ? "bg-success" : "bg-muted-foreground/50"}`}/>{row.status}</span>
        </li>)}
      </ul>
      {sso && !linked("oidc") && <p className="mt-4 max-w-lg text-sm leading-6 text-muted-foreground">{m.sso_methods_connect_hint()}</p>}
      {sso?.only && <p className="mt-4 max-w-lg text-sm leading-6 text-muted-foreground">{m.sso_methods_only_hint()}</p>}
    </>}
  </SettingsSection>;
}
