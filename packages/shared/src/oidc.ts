/**
 * Instance-level OpenID Connect single sign-on, configured by environment. Every problem is
 * reported together and stops startup, so a half-written configuration never silently runs
 * with password-only sign-in (or, worse, with a weaker policy than the operator wrote).
 */
export type OidcConfig = {
  /** Issuer URL without a trailing slash; discovery is read from `<issuer>/.well-known/openid-configuration`. */
  issuer: string;
  clientId: string;
  clientSecret: string;
  /** Label of the "Continue with ..." button. */
  name: string;
  scopes: string[];
  /** Lower-case email domains allowed to sign in; empty allows any. */
  allowedDomains: string[];
  /** Create an account on first sign-in (an address with a pending invitation may always do so). */
  allowSignup: boolean;
  /** Refuse password and email-code sign-in. */
  only: boolean;
  /** Treat an ID token without an `email_verified` claim as verified. An explicit `false` is always refused. */
  assumeEmailVerified: boolean;
};

export const OIDC_PROVIDER_ID = "oidc";
export const OIDC_DEFAULT_SCOPES = "openid email profile";
const KEYS = ["OIDC_ISSUER", "OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET", "OIDC_NAME", "OIDC_SCOPES", "OIDC_ALLOWED_DOMAINS", "OIDC_ALLOW_SIGNUP", "OIDC_ONLY", "OIDC_ASSUME_EMAIL_VERIFIED"] as const;

export function oidcRedirectUri(appUrl: string) {
  return new URL(`/api/auth/callback/${OIDC_PROVIDER_ID}`, appUrl).href;
}
export function oidcDiscoveryUrl(issuer: string) {
  return `${issuer}/.well-known/openid-configuration`;
}

function isLoopback(host: string) {
  return host === "localhost" || host === "[::1]" || /^127(\.\d{1,3}){3}$/.test(host);
}

export function oidcConfigFromEnv(env: Record<string, string | undefined> = process.env): OidcConfig | null {
  const value = (key: (typeof KEYS)[number]) => env[key]?.trim() || undefined;
  if (!KEYS.some(value)) return null;
  const problems: string[] = [];
  const flag = (key: (typeof KEYS)[number], fallback: boolean) => {
    const raw = value(key);
    if (raw === undefined) return fallback;
    if (raw !== "true" && raw !== "false") { problems.push(`${key} must be "true" or "false"`); return fallback; }
    return raw === "true";
  };
  let issuer = value("OIDC_ISSUER");
  if (!issuer) problems.push("OIDC_ISSUER is required (the issuer URL whose /.well-known/openid-configuration describes the provider)");
  else {
    try {
      const url = new URL(issuer);
      if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback(url.hostname))) problems.push("OIDC_ISSUER must use https (plain http is accepted only for localhost)");
      else if (url.username || url.password || url.search || url.hash) problems.push("OIDC_ISSUER must not contain credentials, a query string or a fragment");
      else issuer = url.href.replace(/\/+$/, "");
    } catch { problems.push("OIDC_ISSUER is not a valid URL"); }
  }
  const clientId = value("OIDC_CLIENT_ID"), clientSecret = value("OIDC_CLIENT_SECRET");
  if (!clientId) problems.push("OIDC_CLIENT_ID is required");
  if (!clientSecret) problems.push("OIDC_CLIENT_SECRET is required");
  const name = value("OIDC_NAME") ?? "SSO";
  if (name.length > 40 || /[\u0000-\u001f<>]/.test(name)) problems.push("OIDC_NAME must be at most 40 characters without control characters or angle brackets");
  const scopes = (value("OIDC_SCOPES") ?? OIDC_DEFAULT_SCOPES).split(/[\s,]+/).filter(Boolean);
  if (!scopes.includes("openid")) problems.push('OIDC_SCOPES must include "openid"');
  if (scopes.some(scope => /[^\x21\x23-\x5b\x5d-\x7e]/.test(scope))) problems.push("OIDC_SCOPES contains an invalid scope token");
  const allowedDomains = (value("OIDC_ALLOWED_DOMAINS") ?? "").split(/[\s,]+/).filter(Boolean).map(domain => domain.replace(/^@/, "").toLowerCase());
  for (const domain of allowedDomains) if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(domain)) problems.push(`OIDC_ALLOWED_DOMAINS entry "${domain}" is not a domain such as example.com`);
  const allowSignup = flag("OIDC_ALLOW_SIGNUP", env.ALLOW_SIGNUP === "true");
  const only = flag("OIDC_ONLY", false);
  const assumeEmailVerified = flag("OIDC_ASSUME_EMAIL_VERIFIED", false);
  if (problems.length) throw new Error(`Invalid OpenID Connect configuration:\n- ${problems.join("\n- ")}`);
  return { issuer: issuer!, clientId: clientId!, clientSecret: clientSecret!, name, scopes, allowedDomains: [...new Set(allowedDomains)], allowSignup, only, assumeEmailVerified };
}
