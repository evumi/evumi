import { expect, test } from "bun:test";
import { localPath, rememberSsoReturn, ssoErrorMessage, takeSsoReturn } from "./sso";

test("every error the sign-in redirect can leave has a message, and unknown ones fall back to a generic one", () => {
  const codes = ["sso_domain_not_allowed", "sso_signup_disabled", "sso_email_not_verified", "account_not_linked", "access_denied", "email_not_found", "state_mismatch", "SSO_ONLY", "invalid_code", "nonce_binding_missing"];
  const texts = codes.map(code => ssoErrorMessage(code));
  for (const text of texts) expect(text).toBeString();
  expect(ssoErrorMessage("something_new")).toBe(ssoErrorMessage("invalid_code"));
  expect(ssoErrorMessage(null)).toBeUndefined();
  expect(new Set(texts.slice(0, 7)).size).toBe(7);
});

test("only same-origin paths survive the round trip", () => {
  expect(localPath("/invitations/abc")).toBe("/invitations/abc");
  for (const bad of ["//evil.test", "/\\evil.test", "https://evil.test", "javascript:alert(1)", "", undefined, 3, "/a\nb"]) expect(localPath(bad)).toBeUndefined();
  const store = new Map<string, string>();
  const storage = { setItem: (k: string, v: string) => void store.set(k, v), getItem: (k: string) => store.get(k) ?? null, removeItem: (k: string) => void store.delete(k) };
  rememberSsoReturn(storage, { search: "?client_id=x&sig=y", callback: "/oauth/consent?a=b" });
  expect(takeSsoReturn(storage)).toEqual({ search: "?client_id=x&sig=y", callback: "/oauth/consent?a=b" });
  expect(takeSsoReturn(storage)).toBeUndefined();
  rememberSsoReturn(storage, { search: "?x", callback: "https://evil.test" });
  expect(takeSsoReturn(storage)).toEqual({ search: "?x", callback: undefined });
  store.set("evumi:sso-return", JSON.stringify({ search: "#frag" }));
  expect(takeSsoReturn(storage)).toBeUndefined();
});
