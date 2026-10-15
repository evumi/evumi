import { test, expect } from "bun:test";
import { ControlDatabase } from "@evumi/db";
import { createAuth } from "./server";
import type { OtpMessage, OtpSender } from "./email";

function fixture(allowSignup = true, sender?: OtpSender) {
  const db = new ControlDatabase(":memory:"), sent: OtpMessage[] = [];
  const origin = "http://localhost:8787";
  const auth = createAuth(db, { appUrl: origin, authSecret: crypto.randomUUID() + crypto.randomUUID(), allowSignup,
    sendOtp: sender || (async (message) => { sent.push(message); }) });
  const request = (path: string, body?: unknown, cookie = "") => auth.handler(new Request(origin + "/api/auth" + path, {
    method: body ? "POST" : "GET", headers: { origin, "content-type": "application/json", cookie }, ...(body ? { body: JSON.stringify(body) } : {}),
  }));
  const send = (email: string) => request("/email-otp/send-verification-otp", { email, type: "sign-in" });
  return { db, sent, request, send, origin };
}

test("email OTP verifies new users before creating their organization, consumes codes and keeps existing identities", async () => {
  const f = fixture();
  try {
    const email = "otp@example.test";
    expect((await f.send(email)).status).toBe(200);
    expect(f.db.sqlite.query("SELECT * FROM user").all()).toEqual([]);
    const otp = f.sent.at(-1)!.otp;
    expect(otp).toMatch(/^\d{6}$/);
    expect(JSON.stringify(f.db.sqlite.query("SELECT * FROM verification").all())).not.toContain(otp);
    const result = await f.request("/sign-in/email-otp", { email, otp, name: "OTP Owner" });
    expect(result.status).toBe(200);
    const user = (await result.json()).user;
    expect(user.emailVerified).toBe(true);
    const team = f.db.teams(user.id)[0]!;
    expect(team.role).toBe("owner");
    const cookie = result.headers.getSetCookie().map(v => v.split(";")[0]).join("; ");
    const organizations = await (await f.request("/organization/list", undefined, cookie)).json();
    expect(organizations[0].id).toBe(team.id);
    expect((await f.request("/sign-in/email-otp", { email, otp })).status).not.toBe(200);
    expect((await f.request("/sign-up/email", { email: "bypass@example.test", name: "Bypass", password: crypto.randomUUID() })).status).not.toBe(200);
    await f.send(email);
    const again = await f.request("/sign-in/email-otp", { email, otp: f.sent.at(-1)!.otp });
    expect((await again.json()).user.id).toBe(user.id);
    expect(f.db.teams(user.id)).toHaveLength(1);
  } finally { f.db.close(); }
});

test("email OTP rejects expired and exhausted codes, and disabled signup creates no accounts", async () => {
  const f = fixture();
  try {
    const email = "expire@example.test";
    await f.send(email);
    f.db.sqlite.exec("UPDATE verification SET expires_at=0");
    expect((await f.request("/sign-in/email-otp", { email, otp: f.sent.at(-1)!.otp })).status).not.toBe(200);
    await f.send(email);
    const correct = f.sent.at(-1)!.otp, wrong = correct === "000000" ? "111111" : "000000";
    for (let i = 0; i < 5; i++) expect((await f.request("/sign-in/email-otp", { email, otp: wrong })).status).not.toBe(200);
    expect((await f.request("/sign-in/email-otp", { email, otp: correct })).status).not.toBe(200);
    expect(f.db.sqlite.query("SELECT * FROM user").all()).toEqual([]);
  } finally { f.db.close(); }
  const closed = fixture(false);
  try { await closed.send("new@example.test"); expect(closed.sent).toHaveLength(0); expect(closed.db.sqlite.query("SELECT * FROM user").all()).toEqual([]); }
  finally { closed.db.close(); }
});

test("mail failures are not reported as successful delivery", async () => {
  const f = fixture(true, async () => { throw new Error("mail unavailable"); });
  try { expect((await f.send("fail@example.test")).ok).toBe(false); }
  finally { f.db.close(); }
});

test("email OTP login resumes a signed MCP OAuth request", async () => {
  const f = fixture();
  try {
    const registered = await f.request("/oauth2/register", { client_name: "OTP OAuth test", application_type: "native", redirect_uris: ["http://127.0.0.1:54321/callback"], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], scope: "analytics:read offline_access" });
    expect(registered.status).toBeLessThan(300);
    const client = await registered.json();
    const params = new URLSearchParams({ client_id: client.client_id, redirect_uri: "http://127.0.0.1:54321/callback", response_type: "code", scope: "analytics:read", state: crypto.randomUUID(), code_challenge: "a".repeat(43), code_challenge_method: "S256", resource: f.origin + "/api/mcp" });
    const start = await f.request("/oauth2/authorize?" + params);
    const signed = new URL(start.headers.get("location")!, f.origin).search.slice(1);
    await f.send("oauth@example.test");
    const response = await f.request("/sign-in/email-otp", { email: "oauth@example.test", otp: f.sent.at(-1)!.otp, oauth_query: signed });
    const result = await response.json();
    expect(result.redirect).toBe(true);
    expect(new URL(result.url, f.origin).pathname).toBe("/oauth/consent");
  } finally { f.db.close(); }
});
