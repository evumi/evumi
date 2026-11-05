import { createHash, randomUUID } from "node:crypto";
import type { ControlDatabase } from "@evumi/db";
import { SDK_SCOPES, sdkResourceIdentifier } from "@evumi/auth/server";
import packageInfo from "../../../../package.json";
import { ensureInstanceIdentity } from "./instance-identity";

type Enrollment = {
  contract: 1;
  provider_id: string;
  client: { client_id: string; client_name: string; redirect_uris: string[]; token_endpoint_auth_method: string; jwks_uri: string; scopes: string[] };
  host: { kind: "berth"; panel_url: string; account: { id: string; name: string } };
  refresh_after?: number;
};

function validUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return !url.username && !url.password && !url.hash && (url.protocol === "https:" || (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)));
  } catch { return false; }
}

function parseEnrollment(value: unknown, enrollUrl: string): Enrollment {
  const v = value as Enrollment | null;
  const text = (s: unknown): s is string => typeof s === "string" && s.length > 0 && s.length <= 2048;
  if (!v || v.contract !== 1 || !text(v.provider_id) || !v.client || !text(v.client.client_id) || !text(v.client.client_name) ||
      v.client.token_endpoint_auth_method !== "private_key_jwt" || !validUrl(v.client.jwks_uri) ||
      !Array.isArray(v.client.redirect_uris) || !v.client.redirect_uris.length || !v.client.redirect_uris.every(validUrl) ||
      !Array.isArray(v.client.scopes) || !v.client.scopes.length || !v.client.scopes.every(s => SDK_SCOPES.includes(s)) ||
      !v.host || v.host.kind !== "berth" || !validUrl(v.host.panel_url) || !v.host.account || !text(v.host.account.id) || !text(v.host.account.name) ||
      new URL(v.host.panel_url).origin !== new URL(enrollUrl).origin ||
      new URL(v.client.jwks_uri).origin !== new URL(v.host.panel_url).origin ||
      !v.client.redirect_uris.every(uri => new URL(uri).origin === new URL(v.host.panel_url).origin) ||
      (v.refresh_after !== undefined && (!Number.isFinite(v.refresh_after) || v.refresh_after <= 0))) throw new Error("Invalid enrollment response");
  return v;
}

export class HostEnrollment {
  private timer?: ReturnType<typeof setTimeout>;
  private pending?: Promise<void>;
  private abort?: AbortController;
  private stopped = true;
  private failures = 0;
  private readonly tokenHash: string;

  constructor(private db: ControlDatabase, private appUrl: string, private url: string, private token: string, private key: Buffer, private request: typeof fetch = fetch) {
    this.tokenHash = createHash("sha256").update(token).digest("hex");
  }

  start() {
    if (!this.stopped) return;
    this.stopped = false;
    this.schedule(0);
  }

  private schedule(ms: number) {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.pending = this.run().finally(() => { this.pending = undefined; });
    }, ms);
  }

  private async run() {
    let delay: number | undefined;
    try {
      delay = await this.enroll();
      this.failures = 0;
    } catch {
      // Never log fetch errors or response bodies: they can contain credentials.
      const ceiling = Math.min(3600000, 5000 * 2 ** Math.min(this.failures++, 10));
      delay = ceiling * (0.5 + Math.random() * 0.5);
    }
    if (delay !== undefined) this.schedule(delay);
  }

  async enroll(): Promise<number | undefined> {
    if (!validUrl(this.url) || !this.token) throw new Error("Invalid enrollment configuration");
    const identity = ensureInstanceIdentity(this.db, this.key);
    const controller = new AbortController();
    this.abort = controller;
    const timeout = setTimeout(() => controller.abort(), 25000);
    let response: Response;
    try {
      response = await this.request(this.url, {
        method: "POST", redirect: "manual", signal: controller.signal,
        headers: { authorization: `Bearer ${this.token}`, "content-type": "application/json" },
        body: JSON.stringify({ contract: 1, instance_id: identity.instanceId, app_url: this.appUrl, version: packageInfo.version, api_versions: ["1.0"], instance_key: identity.publicJwk }),
      });
      if (response.status === 410) {
        this.deregister();
        return undefined;
      }
      if (response.status === 403) return undefined;
      if (response.status === 409) {
        const body = await response.json().catch(() => null) as { code?: string; error?: string | { code?: string } } | null;
        const code = typeof body?.error === "object" ? body.error?.code : body?.code ?? body?.error;
        if (code === "instance_conflict")
          this.db.sqlite.query("UPDATE host_enrollments SET last_error='instance_conflict' WHERE token_hash=?").run(this.tokenHash);
      }
      if (!response.ok) throw new Error("Enrollment failed");
      const enrollment = parseEnrollment(await response.json(), this.url);
      this.save(enrollment);
      return Math.min((enrollment.refresh_after ?? 21600) * 1000, 2147483647);
    } finally {
      clearTimeout(timeout);
      if (this.abort === controller) this.abort = undefined;
    }
  }

  private save(v: Enrollment) {
    const db = this.db.sqlite;
    const client = v.client;
    const now = Date.now();
    const resource = sdkResourceIdentifier(this.appUrl);
    db.transaction(() => {
      const existing = db.query<{ account_id: string; host_kind: string; panel_url: string }, [string]>("SELECT account_id,host_kind,panel_url FROM host_enrollments WHERE client_id=?").get(client.client_id);
      const occupied = db.query("SELECT 1 FROM oauthClient WHERE clientId=?").get(client.client_id);
      if (occupied && (!existing || existing.account_id !== v.host.account.id || existing.host_kind !== v.host.kind || existing.panel_url !== v.host.panel_url)) throw new Error("Enrollment client ownership conflict");
      const tokenOwner = db.query<{ client_id: string }, [string]>("SELECT client_id FROM host_enrollments WHERE token_hash=?").get(this.tokenHash);
      if (tokenOwner && tokenOwner.client_id !== client.client_id) throw new Error("Enrollment token ownership conflict");
      db.query(`INSERT INTO oauthClient (id,clientId,disabled,skipConsent,createdAt,updatedAt,name,redirectUris,tokenEndpointAuthMethod,jwksUri,scopes,grantTypes,responseTypes,requirePKCE,softwareId,metadata)
        VALUES (?,?,0,0,?,?,?,?,?,?,?,?,?,1,'evumi-analytics-host',?)
        ON CONFLICT(clientId) DO UPDATE SET disabled=0,skipConsent=0,updatedAt=excluded.updatedAt,name=excluded.name,redirectUris=excluded.redirectUris,tokenEndpointAuthMethod=excluded.tokenEndpointAuthMethod,jwksUri=excluded.jwksUri,scopes=excluded.scopes,grantTypes=excluded.grantTypes,responseTypes=excluded.responseTypes,requirePKCE=1,metadata=excluded.metadata`)
        .run(randomUUID(), client.client_id, now, now, client.client_name, JSON.stringify(client.redirect_uris), client.token_endpoint_auth_method, client.jwks_uri, JSON.stringify(client.scopes), JSON.stringify(["authorization_code", "refresh_token"]), JSON.stringify(["code"]), JSON.stringify({ managed_host: true }));
      db.query('INSERT OR IGNORE INTO oauthResource (id,identifier,name,allowedScopes,createdAt,updatedAt) VALUES (?,?,?,?,?,?)').run(randomUUID(), resource, "Evumi SDK", JSON.stringify(SDK_SCOPES), now, now);
      db.query('INSERT OR IGNORE INTO oauthClientResource (id,clientId,resourceId,createdAt) VALUES (?,?,?,?)').run(randomUUID(), client.client_id, resource, now);
      db.query(`INSERT INTO host_enrollments (client_id,host_kind,account_id,account_name,panel_url,provider_id,status,enrolled_at,last_seen_at,token_hash)
        VALUES (?,?,?,?,?,?,'active',?,?,?) ON CONFLICT(client_id) DO UPDATE SET account_name=excluded.account_name,provider_id=excluded.provider_id,status='active',last_error=NULL,last_seen_at=excluded.last_seen_at,token_hash=excluded.token_hash`)
        .run(client.client_id, v.host.kind, v.host.account.id, v.host.account.name, v.host.panel_url, v.provider_id, now, now, this.tokenHash);
    })();
  }

  private deregister() {
    const db = this.db.sqlite;
    db.transaction(() => {
      const row = db.query<{ client_id: string }, [string]>("SELECT client_id FROM host_enrollments WHERE token_hash=? AND status='active'").get(this.tokenHash);
      if (!row) return;
      db.query("UPDATE host_enrollments SET status='deregistered',last_error=NULL WHERE client_id=? AND token_hash=?").run(row.client_id, this.tokenHash);
      const now = Date.now();
      db.query('UPDATE oauthClient SET disabled=1,updatedAt=? WHERE clientId=?').run(now, row.client_id);
      db.query('UPDATE oauthAccessToken SET revoked=COALESCE(revoked,?) WHERE clientId=?').run(now, row.client_id);
      db.query('UPDATE oauthRefreshToken SET revoked=COALESCE(revoked,?) WHERE clientId=?').run(now, row.client_id);
      db.query('DELETE FROM oauthConsent WHERE clientId=?').run(row.client_id);
      db.query('UPDATE integration_grants SET revoked_at=? WHERE client_id=? AND revoked_at IS NULL').run(now, row.client_id);
      db.query('UPDATE mcp_grants SET revoked_at=? WHERE client_id=? AND revoked_at IS NULL').run(now, row.client_id);
    })();
  }

  async close() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.abort?.abort();
    await this.pending;
  }
}
