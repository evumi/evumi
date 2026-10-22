import { requirePublicSection } from "@evumi/shared";
import {
  createHash,
  randomBytes,
} from "node:crypto";
import type { ControlDatabase } from "@evumi/db";
import { HttpError, object, string, type Site } from "@evumi/shared";
import { seal, unseal } from "./sealed-credentials";
import { TeamGoogleSettings, clientBinding, type GoogleClient } from "./google-settings";
import { seoQuerySchema } from "./seo-query";
export { seal, unseal } from "./sealed-credentials";
type Tokens = {
  client_id?: string;
  access_token: string;
  refresh_token: string;
  expires_at: number;
  scope: string;
};
type Connection = {
  credentials: string;
  property: string | null;
  connected_at: number;
};
export type GooglePurpose = "search-console" | "ga4";
const scopes = {
  "search-console": "https://www.googleapis.com/auth/webmasters.readonly",
  ga4: "https://www.googleapis.com/auth/analytics.readonly",
};
export class GoogleApiError extends HttpError {
  constructor(
    status: number,
    message: string,
    readonly retryAfter = 0,
  ) {
    super(status, message);
  }
}
type Fetcher = (input: string, init?: RequestInit) => Promise<Response>;
export class GoogleIntegration {
  private refreshes = new Map<string, Promise<Tokens>>();
  private cache = new Map<string, { expires: number; value: unknown }>();
  private clientId = process.env.GOOGLE_CLIENT_ID || "";
  private clientSecret = process.env.GOOGLE_CLIENT_SECRET || "";
  private key = Buffer.from(process.env.TOKEN_ENCRYPTION_KEY || "", "base64");
  constructor(
    private db: ControlDatabase,
    private appUrl: string,
    private fetcher: Fetcher = fetch,
  ) { this.settings = new TeamGoogleSettings(db, this.key, {clientId:this.clientId,clientSecret:this.clientSecret}, appUrl); }
  readonly settings: TeamGoogleSettings;
  private client(teamId: string) {
    this.settings.requireKey();
    const client=this.settings.get(teamId);
    if (!client.clientId || !client.clientSecret) throw new HttpError(503, "请团队管理员在团队设置中配置 Google Client ID 和 Secret。");
    return client;
  }
  private siteTeam(siteId: string) {
    const row=this.db.sqlite.query<{team_id:string},[string]>("SELECT team_id FROM sites WHERE id=?").get(siteId);
    if(!row)throw new HttpError(404,"Site not found");
    return row.team_id;
  }
  get configured() {
    return !!(this.clientId && this.clientSecret && this.key.length === 32);
  }
  private admin(userId: string, siteId: string) {
    const site = this.db.site(userId, siteId);
    this.db.requireTeamAdmin(userId, site.teamId);
    return site;
  }
  private connection(
    siteId: string,
    purpose: GooglePurpose = "search-console",
  ): (Connection & { id?: string }) | null {
    if (purpose === "ga4")
      return this.db.sqlite
        .query<
          Connection & { id: string },
          [string]
        >("SELECT id,credentials,NULL property,connected_at FROM google_ga4_connections WHERE site_id=?")
        .get(siteId);
    return this.db.sqlite
      .query<
        Connection,
        [string]
      >("SELECT credentials,property,connected_at FROM google_connections WHERE site_id=?")
      .get(siteId);
  }
  private callback() {
    return new URL("/api/integrations/google/callback", this.appUrl).href;
  }
  private needsReconnect(siteId:string, c:Connection|null, purpose:GooglePurpose='search-console') {
    if(!c)return false;
    try {
      const tokens=unseal<Tokens>(c.credentials,this.key,siteId+(purpose==='ga4'?':ga4':''));
      const grantClientId=tokens.client_id||this.clientId;
      return !grantClientId||grantClientId!==this.settings.get(this.siteTeam(siteId)).clientId;
    } catch { return true; }
  }
  status(
    userId: string,
    siteId: string,
    purpose: GooglePurpose = "search-console",
  ) {
    const site = this.db.site(userId, siteId),
      c = this.connection(siteId, purpose);
    const needsReconnect=this.needsReconnect(siteId,c,purpose);
    return {
      configured: this.settings.configured(site.teamId),
      connected: !!c && !needsReconnect,
      needsReconnect,
      property: needsReconnect ? null : c?.property || null,
      connectedAt: c?.connected_at,
      canManage: ["owner", "admin"].includes(
        this.db.teamRole(userId, site.teamId),
      ),
    };
  }
  start(
    userId: string,
    siteId: string,
    purpose: GooglePurpose = "search-console",
  ) {
    const site = this.admin(userId, siteId), client = this.client(site.teamId);
    const state = randomBytes(32).toString("base64url"),
      verifier = randomBytes(32).toString("base64url");
    this.db.sqlite
      .query(
        "DELETE FROM google_oauth_states WHERE expires_at<? OR (user_id=? AND purpose=?)",
      )
      .run(Date.now(), userId, purpose);
    this.db.sqlite
      .query(
        "INSERT INTO google_oauth_states(state_hash,user_id,site_id,verifier,expires_at,purpose,client_binding) VALUES (?,?,?,?,?,?,?)",
      )
      .run(
        createHash("sha256").update(state).digest("hex"),
        userId,
        siteId,
        verifier,
        Date.now() + 600000,
        purpose,
        clientBinding(client),
      );
    const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    url.search = new URLSearchParams({
      client_id: client.clientId,
      redirect_uri: this.callback(),
      response_type: "code",
      scope: scopes[purpose],
      access_type: "offline",
      prompt: "consent",
      include_granted_scopes: "true",
      state,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
    }).toString();
    return { url: url.href };
  }
  async callbackResult(userId: string, query: Record<string, unknown>) {
    const state = string(query.state, "OAuth state", 200);
    const row = this.db.sqlite
      .query<
        { site_id: string; verifier: string; purpose: GooglePurpose; client_binding: string | null },
        [string, string, number]
      >("DELETE FROM google_oauth_states WHERE state_hash=? AND user_id=? AND expires_at>? RETURNING site_id,verifier,purpose,client_binding")
      .get(
        createHash("sha256").update(state).digest("hex"),
        userId,
        Date.now(),
      );
    if (!row)
      throw new HttpError(400, "授权已过期或已使用，请重新连接 Google。");
    const site = this.admin(userId, row.site_id),
      redirect = new URL(`/${encodeURIComponent(site.domain)}/${row.purpose === "ga4" ? "settings/integrations" : "seo"}`, this.appUrl);
    if (query.error) {
      redirect.searchParams.set("google", "denied");
      return redirect.href;
    }
    const client = this.client(site.teamId);
    if (row.client_binding !== clientBinding(client)) throw new HttpError(409, "Google 配置已更改，请重新发起授权。");
    const code = string(query.code, "OAuth code", 3000),
      response = await this.tokenRequest({
        code,
        code_verifier: row.verifier,
        grant_type: "authorization_code",
      }, client);
    if (clientBinding(this.client(site.teamId)) !== clientBinding(client)) throw new HttpError(409, "Google 配置已更改，请重新发起授权。");
    if (!response.refresh_token || !response.access_token)
      throw new HttpError(400, "Google 未返回离线授权，请重新授权并允许访问。");
    if (
      !String(response.scope || "")
        .split(" ")
        .includes(scopes[row.purpose])
    )
      throw new HttpError(
        400,
        row.purpose === "ga4"
          ? "请允许读取 Google Analytics。"
          : "请允许读取 Search Console。",
      );
    const tokens: Tokens = {
      client_id: client.clientId,
      access_token: String(response.access_token),
      refresh_token: String(response.refresh_token),
      expires_at: Date.now() + Number(response.expires_in || 3600) * 1000,
      scope: String(response.scope || ""),
    };
    // Separate grants prevent reconnecting Analytics from replacing Search Console's account or resource.
    if (row.purpose === "ga4")
      this.db.sqlite
        .query(
          "INSERT INTO google_ga4_connections VALUES (?,?,?,?) ON CONFLICT(site_id) DO UPDATE SET id=excluded.id,credentials=excluded.credentials,connected_at=excluded.connected_at",
        )
        .run(
          site.id,
          crypto.randomUUID(),
          seal(tokens, this.key, site.id + ":ga4"),
          Date.now(),
        );
    else
      this.db.sqlite
        .query(
          "INSERT INTO google_connections VALUES (?,?,NULL,?) ON CONFLICT(site_id) DO UPDATE SET credentials=excluded.credentials,property=NULL,connected_at=excluded.connected_at",
        )
        .run(site.id, seal(tokens, this.key, site.id), Date.now());
    this.cache.clear();
    return redirect.href;
  }
  private async tokenRequest(fields: Record<string, string>, client: GoogleClient) {
    let r: Response;
    try {
      r = await this.fetcher("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          ...fields,
          client_id: client.clientId,
          client_secret: client.clientSecret,
          redirect_uri: this.callback(),
        }),
        signal: AbortSignal.timeout(15000),
      });
    } catch {
      throw new HttpError(502, "Google 暂时无法连接，请重试。");
    }
    if (!r.ok)
      throw new HttpError(
        r.status === 429 ? 429 : r.status >= 500 ? 502 : 401,
        r.status >= 500 || r.status === 429
          ? "Google 授权服务暂时不可用，请稍后重试。"
          : "Google 授权已失效，请重新连接。",
      );
    return (await r.json()) as Record<string, unknown>;
  }
  private async tokens(
    siteId: string,
    purpose: GooglePurpose = "search-console",
    force = false,
  ): Promise<Tokens> {
    const teamId = this.siteTeam(siteId), client = this.client(teamId);
    const c = this.connection(siteId, purpose);
    if (!c) throw new HttpError(409, "请先连接 Google。");
    let tokens: Tokens;
    const aad = siteId + (purpose === "ga4" ? ":ga4" : "");
    try {
      tokens = unseal<Tokens>(c.credentials, this.key, aad);
    } catch {
      throw new HttpError(503, "无法读取授权，请管理员检查加密密钥。");
    }
    const grantClientId = tokens.client_id || this.clientId;
    if (grantClientId && grantClientId !== client.clientId) throw new HttpError(409, "团队已更换 Google 应用，请为此站点重新授权。");
    if (!force && tokens.expires_at > Date.now() + 60000) return tokens;
    const refreshKey = purpose + ":" + siteId;
    let running = this.refreshes.get(refreshKey);
    if (running) return running;
    running = (async () => {
      const r = await this.tokenRequest({
        refresh_token: tokens.refresh_token,
        grant_type: "refresh_token",
      }, client);
      if (clientBinding(this.client(teamId)) !== clientBinding(client)) throw new HttpError(409, "Google 配置已更改，请重试。");
      if (typeof r.access_token !== "string")
        throw new HttpError(502, "Google 返回了无效的授权响应。");
      const updated = {
        ...tokens,
        client_id: client.clientId,
        access_token: r.access_token,
        refresh_token:
          typeof r.refresh_token === "string"
            ? r.refresh_token
            : tokens.refresh_token,
        expires_at: Date.now() + Number(r.expires_in || 3600) * 1000,
      };
      const table =
        purpose === "ga4" ? "google_ga4_connections" : "google_connections";
      const saved = this.db.sqlite
        .query(
          `UPDATE ${table} SET credentials=? WHERE site_id=? AND credentials=?`,
        )
        .run(seal(updated, this.key, aad), siteId, c.credentials);
      if (!saved.changes)
        throw new HttpError(409, "Google 连接已更改，请重试。");
      return updated;
    })().finally(() => this.refreshes.delete(refreshKey));
    this.refreshes.set(refreshKey, running);
    return running;
  }
  ga4Connection(userId: string, siteId: string) {
    this.admin(userId, siteId);
    const c = this.connection(siteId, "ga4");
    if (!c?.id) throw new HttpError(409, "请先授权 Google Analytics。");
    return c.id;
  }
  async ga4Request(
    userId: string,
    siteId: string,
    connectionId: string,
    api: "admin" | "data",
    path: string,
    body?: object,
  ) {
    const assert = () => {
      if (this.ga4Connection(userId, siteId) !== connectionId)
        throw new HttpError(409, "Google 连接已更改，请确认后重试导入。");
    };
    assert();
    if (
      !/^(accountSummaries(?:\?[^#]*)?|properties\/\d+(?:(?::runReport|:checkCompatibility)|(?:\/metadata))?)$/.test(
        path,
      )
    )
      throw new HttpError(400, "Invalid Google API path");
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await this.tokens(siteId, "ga4", attempt === 1);
      assert();
      let r: Response;
      try {
        r = await this.fetcher(
          `https://${api === "admin" ? "analyticsadmin" : "analyticsdata"}.googleapis.com/v1beta/${path}`,
          {
            method: body ? "POST" : "GET",
            headers: {
              authorization: `Bearer ${token.access_token}`,
              "content-type": "application/json",
            },
            body: body ? JSON.stringify(body) : undefined,
            signal: AbortSignal.timeout(30000),
          },
        );
      } catch {
        throw new GoogleApiError(502, "Google Analytics 暂时无法连接。");
      }
      try {
        assert();
      } catch (error) {
        await r.body?.cancel();
        throw error;
      }
      if (r.status === 401 && attempt === 0) {
        await r.body?.cancel();
        continue;
      }
      if (!r.ok) {
        await r.body?.cancel();
        const seconds = Number(r.headers.get("retry-after"));
        throw new GoogleApiError(
          r.status === 401
            ? 401
            : r.status === 403
              ? 403
              : r.status === 429
                ? 429
                : [400, 404].includes(r.status)
                  ? 422
                  : 502,
          r.status === 401
            ? "Google 授权已失效，请重新连接。"
            : r.status === 403
              ? "Google 未允许读取此资源，请检查权限和 Analytics API。"
              : r.status === 429
                ? "Google 配额暂时不足，稍后自动重试。"
                : "Google Analytics 查询失败。",
          Number.isFinite(seconds)
            ? Math.min(3600000, Math.max(0, seconds * 1000))
            : 0,
        );
      }
      // Read a bounded JSON response, including chunked responses without Content-Length.
      const reader = r.body?.getReader();
      if (!reader) throw new GoogleApiError(502, "Google 返回空响应。");
      const chunks: Uint8Array[] = [];
      let bytes = 0;
      try {
        for (;;) {
          const next = await reader.read();
          if (next.done) break;
          bytes += next.value.length;
          if (bytes > 16 * 1024 * 1024)
            throw new GoogleApiError(413, "Google 报表响应超过内存限制。");
          chunks.push(next.value);
        }
        assert();
        return JSON.parse(Buffer.concat(chunks).toString()) as Record<
          string,
          any
        >;
      } finally {
        await reader.cancel().catch(() => {});
      }
    }
    throw new GoogleApiError(401, "请重新连接 Google。");
  }
  private async request(siteId: string, path: string, body?: object) {
    const tokens = await this.tokens(siteId);
    let response: Response;
    try {
      response = await this.fetcher(
        "https://www.googleapis.com/webmasters/v3/" + path,
        {
          method: body ? "POST" : "GET",
          headers: {
            authorization: `Bearer ${tokens.access_token}`,
            "content-type": "application/json",
          },
          body: body ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(20000),
        },
      );
    } catch {
      throw new HttpError(502, "Search Console 暂时无法连接。");
    }
    if (!response.ok)
      throw new HttpError(
        response.status === 401 ? 401 : response.status === 403 ? 403 : 502,
        response.status === 401
          ? "Google 授权已过期，请重新连接。"
          : response.status === 403
            ? "Google 未允许访问此资源。请检查账户权限并启用 Search Console API。"
            : "Search Console 查询失败，请稍后重试。",
      );
    return (await response.json()) as Record<string, any>;
  }
  async properties(userId: string, siteId: string) {
    const site = this.admin(userId, siteId),
      result = await this.request(siteId, "sites");
    return (result.siteEntry || [])
      .filter(
        (p: { siteUrl: string; permissionLevel: string }) =>
          p.permissionLevel !== "siteUnverifiedUser" &&
          propertyMatches(p.siteUrl, site.domain),
      )
      .map((p: { siteUrl: string; permissionLevel: string }) => ({
        url: p.siteUrl,
        permission: p.permissionLevel,
      }));
  }
  async selectProperty(userId: string, siteId: string, value: unknown) {
    this.admin(userId, siteId);
    const property = string(value, "Search Console property", 2000),
      properties = await this.properties(userId, siteId);
    if (!properties.some((p: { url: string }) => p.url === property))
      throw new HttpError(
        403,
        "此资源不属于当前站点，或 Google 账户没有访问权限。",
      );
    this.db.sqlite
      .query("UPDATE google_connections SET property=? WHERE site_id=?")
      .run(property, siteId);
    this.cache.clear();
    return { property };
  }
  disconnect(
    userId: string,
    siteId: string,
    purpose: GooglePurpose = "search-console",
  ) {
    this.admin(userId, siteId);
    this.db.sqlite
      .query(
        `DELETE FROM ${purpose === "ga4" ? "google_ga4_connections" : "google_connections"} WHERE site_id=?`,
      )
      .run(siteId);
    this.db.sqlite
      .query("DELETE FROM google_oauth_states WHERE site_id=? AND purpose=?")
      .run(siteId, purpose);
    this.cache.clear();
    return { ok: true };
  }
  reportStatus(userId: string | null, siteId: string) {
    const site = this.db.reportSite(userId, siteId), c = this.connection(siteId);
    requirePublicSection(site, "seo");
    const needsReconnect=this.needsReconnect(siteId,c);
    return { connected: !!c && !needsReconnect, property: needsReconnect ? null : c?.property || null, needsReconnect, canManage: !!site.canManage };
  }
  async report(userId: string | null, siteId: string, input: unknown, allowPublic = false) {
    return this.reportCard(userId, siteId, input, "all", allowPublic);
  }
  async reportOverview(userId: string | null, siteId: string, input: unknown, allowPublic = false) {
    const { dimension, search, limit, offset, ...scope } = object(input);
    return this.reportCard(userId, siteId, scope, "overview", allowPublic);
  }
  async reportBreakdown(userId: string | null, siteId: string, input: unknown, dimension: "query" | "page" | "country" | "device" | "searchAppearance", allowPublic = false) {
    return this.reportCard(userId, siteId, { ...object(input), dimension }, "breakdown", allowPublic);
  }
  private async reportCard(userId: string | null, siteId: string, input: unknown, card: "all" | "overview" | "breakdown", allowPublic: boolean) {
    const site = allowPublic ? this.db.reportSite(userId, siteId) : this.db.site(userId!, siteId);
    requirePublicSection(site, "seo");
    const parsed = seoQuerySchema.safeParse(input);
    if (!parsed.success)
      throw new HttpError(400, "无效的 SEO 查询，请选择 16 个月以内的日期。");
    const { startDate, endDate, dimension, offset, search, filters, type, limit } = parsed.data;
    const c = this.connection(siteId);
    if (!c?.property)
      throw new HttpError(409, "请先选择 Search Console 资源。");
    const key = JSON.stringify([
        card,
        siteId,
        c.connected_at,
        clientBinding(this.client(site.teamId)),
        c.property,
        startDate,
        endDate,
        dimension,
        offset,
        search,
        filters,
        type,
        limit,
      ]),
      cached = this.cache.get(key);
    if (cached && cached.expires > Date.now()) return cached.value;
    const path =
      "sites/" + encodeURIComponent(c.property) + "/searchAnalytics/query";
    const hostname = site.domain.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const base = {
      startDate,
      endDate,
      type,
      dataState: "final",
      dimensionFilterGroups: [
        {
          groupType: "and",
          filters: [
            {
              dimension: "page",
              operator: "includingRegex",
              expression: `^https?://${hostname}(:[0-9]+)?(/|$)`,
            },
            ...(search
              ? [{ dimension, operator: "contains", expression: search }]
              : []),
            ...filters,
          ],
        },
      ],
    };
    const [summary, trend, details] = await Promise.all([
      card === "breakdown" ? undefined : this.request(siteId, path, { ...base, rowLimit: 1 }),
      card === "breakdown" ? undefined : this.request(siteId, path, {
        ...base,
        dimensions: ["date"],
        rowLimit: 501,
      }),
      card === "overview" ? undefined : this.request(siteId, path, {
        ...base,
        dimensions: [dimension],
        startRow: offset,
        rowLimit: limit + 1,
      }),
    ]);
    const value = {
      ...(card === "breakdown" ? {} : { summary: summary?.rows?.[0] || {
        clicks: 0,
        impressions: 0,
        ctr: 0,
        position: 0,
      },
      trend: trend?.rows || [] }),
      ...(card === "overview" ? {} : {
        rows: (details?.rows || []).slice(0, limit),
        hasMore: (details?.rows || []).length > limit,
      }),
      property: c.property,
      timezone: "America/Los_Angeles",
    };
    if (this.cache.size >= 64)
      this.cache.delete(this.cache.keys().next().value!);
    this.cache.set(key, { expires: Date.now() + 300000, value });
    return value;
  }
}
export function propertyMatches(property: string, domain: string) {
  try {
    const host = property.startsWith("sc-domain:")
      ? property.slice(10)
      : new URL(property).hostname;
    return domain === host || domain.endsWith("." + host);
  } catch {
    return false;
  }
}
