import * as m from "@evumi/i18n/messages";

/** Provider id of the instance's OpenID Connect sign-in: the redirect URI is <APP_URL>/api/auth/callback/oidc. */
export const SSO_PROVIDER = "oidc";
/** What /api/public-config says about single sign-on; null when it is not configured. */
export type SsoConfig = { name: string; only: boolean; available: boolean } | null;

/** `?error=` values the OIDC redirect flow and Evumi's policy leave on the sign-in page. */
export function ssoErrorMessage(code: string | null | undefined): string | undefined {
  if (!code) return undefined;
  switch (code) {
    case "sso_domain_not_allowed": return m.sso_error_domain();
    case "sso_signup_disabled": return m.sso_error_signup();
    case "sso_email_not_verified": return m.sso_error_unverified();
    case "account_not_linked": case "unable_to_link_account": case "email_does_not_match": case "account_already_linked_to_different_user": return m.sso_error_not_linked();
    case "access_denied": return m.sso_error_cancelled();
    case "email_not_found": return m.sso_error_no_email();
    case "state_mismatch": case "state_security_mismatch": case "state_not_found": case "state_invalid": case "invalid_callback_request": case "no_callback_url": return m.sso_error_expired();
    case "SSO_ONLY": return m.sso_error_only();
    case "oauth_provider_not_found": return m.sso_unavailable();
    default: return m.sso_error_provider();
  }
}

/** A same-origin path, or undefined. Never an absolute or protocol-relative URL. */
export function localPath(value: unknown): string | undefined {
  return typeof value === "string" && /^\/(?![/\\])/.test(value) && !/[\u0000-\u001f]/.test(value) ? value : undefined;
}

const KEY = "evumi:sso-return";
/** Where the sign-in page was, kept across the identity provider and the second-factor step. */
export type SsoReturn = { search: string; callback?: string };
export function rememberSsoReturn(storage: Pick<Storage, "setItem"> | undefined, value: SsoReturn) {
  try { storage?.setItem(KEY, JSON.stringify(value)); } catch { /* private mode: the second-factor step then just returns to the default page */ }
}
export function takeSsoReturn(storage: Pick<Storage, "getItem" | "removeItem"> | undefined): SsoReturn | undefined {
  try {
    const raw = storage?.getItem(KEY);
    storage?.removeItem(KEY);
    const parsed = raw ? JSON.parse(raw) as Partial<SsoReturn> : undefined;
    if (!parsed || typeof parsed.search !== "string" || !/^(\?[^#]*)?$/.test(parsed.search)) return undefined;
    return { search: parsed.search, callback: localPath(parsed.callback) };
  } catch { return undefined; }
}
