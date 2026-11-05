import { afterEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { ControlDatabase } from "@evumi/db";
import { HostEnrollment } from "./host-enrollment";

const appUrl = "https://evumi.example";
const url = "https://berth.example/api/v1/integrations/evumi/enroll";
const key = randomBytes(32);
const response = (id = "client-a", account = "org-a") => ({
  contract: 1, provider_id: "provider", client: { client_id: id, client_name: "Berth", redirect_uris: ["https://berth.example/callback"], token_endpoint_auth_method: "private_key_jwt", jwks_uri: "https://berth.example/jwks", scopes: ["reports:read", "offline_access"] },
  host: { kind: "berth", panel_url: "https://berth.example", account: { id: account, name: "Org" } }, refresh_after: 60,
});
let db: ControlDatabase;
afterEach(() => db?.close());
const client = (token: string, handler: typeof fetch) => new HostEnrollment(db, appUrl, url, token, key, handler);
const reply = (body: unknown, status = 200): typeof fetch => (async () => Response.json(body, { status })) as unknown as typeof fetch;

describe("host enrollment", () => {
  test("posts identity and repeats idempotently with the SDK resource", async () => {
    db = new ControlDatabase(":memory:");
    const fetcher = (async (target: any, options: any) => {
      expect(target).toBe(url);
      expect(options.redirect).toBe("manual");
      expect(options.headers.authorization).toBe("Bearer secret-token");
      const body = JSON.parse(options.body);
      expect(body.instance_id).toStartWith("evi_");
      expect(body.instance_key.kty).toBe("EC");
      expect(JSON.stringify(body)).not.toContain("secret-token");
      return Response.json(response());
    }) as typeof fetch;
    const instance = client("secret-token", fetcher);
    expect(await instance.enroll()).toBe(60000);
    expect(await instance.enroll()).toBe(60000);
    expect(db.sqlite.query('SELECT count(*) n FROM oauthClient').get()).toEqual({ n: 1 });
    expect(db.sqlite.query('SELECT resourceId FROM oauthClientResource').get()).toEqual({ resourceId: `${appUrl}/api/sdk` });
    const row = db.sqlite.query<{token_hash:string},[]>('SELECT token_hash FROM host_enrollments').get()!;
    expect(row.token_hash).not.toContain("secret-token");
  });
  test("rejects client ownership collisions and errors without modifying registrations", async () => {
    db = new ControlDatabase(":memory:");
    await client("one", reply(response())).enroll();
    await expect(client("two", reply(response("client-a", "org-b"))).enroll()).rejects.toThrow();
    await expect(client("one", reply({}, 500)).enroll()).rejects.toThrow();
    expect(await client("one", reply({error: {code: "not_production"}}, 403)).enroll()).toBeUndefined();
    expect(await client("one", reply({error: {code: "unknown"}}, 403)).enroll()).toBeUndefined();
    await expect(client("one", reply({error: {code: "instance_conflict"}}, 409)).enroll()).rejects.toThrow();
    expect(db.sqlite.query('SELECT last_error FROM host_enrollments').get()).toEqual({ last_error: "instance_conflict" });
    expect(db.sqlite.query('SELECT account_id,status FROM host_enrollments').get()).toEqual({ account_id: "org-a", status: "active" });
  });
  test("rejects cross-origin and credential-bearing client endpoints", async () => {
    db = new ControlDatabase(":memory:");
    for (const overrides of [
      { jwks_uri: "https://attacker.example/jwks" },
      { redirect_uris: ["https://attacker.example/callback"] },
      { jwks_uri: "https://user@berth.example/jwks" },
      { redirect_uris: ["https://berth.example/callback#fragment"] },
    ]) {
      const payload = response();
      Object.assign(payload.client, overrides);
      await expect(client("one", reply(payload)).enroll()).rejects.toThrow();
    }
    expect(db.sqlite.query('SELECT count(*) n FROM oauthClient').get()).toEqual({ n: 0 });
  });
  test("410 only revokes the current token's client, including after rotation", async () => {
    db = new ControlDatabase(":memory:");
    await client("old", reply(response())).enroll();
    await client("other", reply(response("client-b", "org-b"))).enroll();
    await client("new", reply(response())).enroll();
    db.sqlite.query("INSERT INTO user(id,name,email,created_at,updated_at) VALUES ('u','User','u@example.com',1,1)").run();
    db.sqlite.query("INSERT INTO teams(id,name,created_at) VALUES ('t','Team',1)").run();
    db.sqlite.query("INSERT INTO integration_grants(id,team_id,client_id,site_ids,scopes,approved_at) VALUES ('g','t','client-a','[]','[]',1)").run();
    db.sqlite.query("INSERT INTO oauthRefreshToken(id,token,clientId,userId,expiresAt,createdAt,scopes) VALUES ('r','hashed','client-a','u',9999999999999,1,'[]')").run();
    db.sqlite.query("INSERT INTO oauthAccessToken(id,token,clientId,userId,expiresAt,createdAt,scopes) VALUES ('a','hashed-access','client-a','u',9999999999999,1,'[]')").run();
    await client("old", reply({}, 410)).enroll();
    expect(db.sqlite.query('SELECT disabled FROM oauthClient WHERE clientId=?').get("client-a")).toEqual({ disabled: 0 });
    await client("new", reply({}, 410)).enroll();
    expect(db.sqlite.query('SELECT disabled FROM oauthClient WHERE clientId=?').get("client-a")).toEqual({ disabled: 1 });
    expect(db.sqlite.query<{revoked:number},[string]>('SELECT revoked FROM oauthAccessToken WHERE id=?').get("a")!.revoked).toBeGreaterThan(1_000_000_000_000);
    expect(db.sqlite.query<{revoked:number},[string]>('SELECT revoked FROM oauthRefreshToken WHERE id=?').get("r")!.revoked).toBeGreaterThan(1_000_000_000_000);
    expect(db.sqlite.query<{revoked_at:number},[]>('SELECT revoked_at FROM integration_grants WHERE id=\'g\'').get()!.revoked_at).toBeGreaterThan(0);
    expect(db.sqlite.query('SELECT disabled FROM oauthClient WHERE clientId=?').get("client-b")).toEqual({ disabled: 0 });
    expect(db.sqlite.query('SELECT status FROM host_enrollments WHERE client_id=?').get("client-b")).toEqual({ status: "active" });
  });
});
