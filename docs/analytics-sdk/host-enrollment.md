# 受管实例注册（Berth）

部署在 Berth 上的 Evumi（站内实例），在部署生命周期中自动向所属 Berth 组织注册为受管实例，
同时建立 OAuth 客户端信任。注册完成后，Berth 用户在分析页面里直接选中这个实例，经一次 OAuth
登录和同意即可查看，不需要填地址，也不需要动态注册。

**注册只建立「这个实例信任这个 Berth 组织作为 OAuth 客户端」，不授予任何数据访问权限。**
团队和站点的访问只能来自团队 owner/admin 在 OAuth 同意页上的批准
（见 [integration-oauth.md](integration-oauth.md)）。因此，Evumi 运行在 Berth 上，
并不意味着 Berth 能读取它的全部团队。

## 输入

Berth 只为标记为 Evumi 集成的服务、且只在其**生产环境**中注入下列变量：

| 变量 | 来源 | 机密 |
|---|---|---|
| `BERTH_CONFIG_URL`、`BERTH_CONFIG_TOKEN` | 已有平台变量，每个（组织、项目、环境）各一个 | 令牌是机密，会被日志脱敏 |
| `BERTH_ENROLL_URL` | 新增：`{面板公开地址}/api/v1/integrations/evumi/enroll` | 否 |

缺少 `BERTH_ENROLL_URL` 时 Evumi 不做任何事，非 Berth 部署不受影响。不使用 `BETTER_AUTH_SECRET`、
`INTERNAL_API_SECRET` 或任何应用内部密钥。

## 实例身份

- `instance_id`（`evi_…`）和实例密钥对（ES256）在首次启动时生成，存入控制库 `instance_identity` 表。
  私钥用 `TOKEN_ENCRYPTION_KEY` 加密保存。
- 实例身份随数据（控制库）走，不随镜像版本、容器或部署变化。蓝绿部署的新旧容器共享同一个控制库，
  因此身份相同。
- 从备份恢复会得到相同的身份；全新的空库会得到新身份。Berth 发现某个服务的 `instance_id` 变了，
  会把旧连接标记为 `reauth_required`，绝不把旧授权套用到新实例上。

## 流程

```
Evumi app（就绪后，后台任务）                     Berth panel
  │ 1 POST BERTH_ENROLL_URL                          │
  │   Authorization: Bearer BERTH_CONFIG_TOKEN        │
  │   {instance_id, app_url, version, api_versions,   │
  │    instance_key: <公钥 JWK>}                       │
  │ ────────────────────────────────────────────────→ │ 2 令牌 → (组织, 项目, 环境)
  │                                                   │   要求：生产环境；项目中有集成服务；
  │                                                   │   app_url 的主机名是本项目本环境的域名
  │ ←──── 3 GET {app_url}/.well-known/evumi?enrollment_nonce=N（经 Berth 自己的入口）│
  │ ─────── {…, enrollment_proof: JWS(nonce, instance_id, app_url)} ─────────────→ │
  │                                                   │ 4 用第 1 步的公钥验签，
  │                                                   │   upsert 提供方（组织 + instance_id 唯一）
  │ ←──────────────────────────────────────────────── │ 5 200 {client, host, refresh_after}
  │ 6 upsert oauthClient 与 host_enrollments          │
```

第 1 步和第 5 步在同一个 HTTP 请求中完成：Berth 在处理请求的过程中执行第 3、4 步，
总时限 20 秒。

### 请求

```http
POST /api/v1/integrations/evumi/enroll
Authorization: Bearer bcfg_…
Content-Type: application/json

{
  "contract": 1,
  "instance_id": "evi_…",
  "app_url": "https://analytics.example.com",
  "version": "0.3.0",
  "api_versions": ["1.0"],
  "instance_key": { "kty": "EC", "crv": "P-256", "x": "…", "y": "…", "kid": "…" }
}
```

### 实例证明

`GET {app_url}/.well-known/evumi?enrollment_nonce=<32 字节 base64url>` 在正常发现文档之外，
额外返回：

```json
{ "enrollment_proof": "<JWS ES256，载荷 {nonce, instance_id, app_url, iat}，有效期 60 秒>" }
```

Berth 不通过公共 DNS 访问这个地址，而是直接连接自己的入口节点，并设置 `Host`/SNI 为该域名，
从而确认这个域名在 Berth 的路由中确实指向调用方实例。证明失败时返回 409 `instance_unverified`。

### 应答

```json
{
  "contract": 1,
  "provider_id": "anp_…",
  "client": {
    "client_id": "berth-org_xxx-evi_xxx",
    "client_name": "Berth · Acme",
    "redirect_uris": ["https://berth.example.com/api/v1/analytics/oauth/callback"],
    "token_endpoint_auth_method": "private_key_jwt",
    "jwks_uri": "https://berth.example.com/api/v1/integrations/jwks.json",
    "scopes": ["reports:read", "sites:write", "offline_access"]
  },
  "host": {
    "kind": "berth",
    "panel_url": "https://berth.example.com",
    "account": { "id": "org_xxx", "name": "Acme" }
  },
  "refresh_after": 21600
}
```

Evumi 收到应答后：

- 以 `client_id` 为键 upsert `oauthClient`：认证方式为 `private_key_jwt`，`jwks_uri` 取应答值，
  `skipConsent=false`，`metadata.managed_host=true`；
- 在 `host_enrollments(host_kind, account_id, panel_url, client_id, enrolled_at, last_seen_at)`
  中记录该宿主；
- 实例管理页显示「由 Berth 组织 Acme 管理」及最近一次注册时间。

### 错误

| HTTP | code | Evumi 行为 |
|---|---|---|
| 401 | `unauthorized` | 令牌无效，按退避重试 |
| 403 | `not_production` | 这是预览环境，停止重试直到下次启动 |
| 403 | `not_integration` | 服务没有标记为 Evumi 集成，停止重试直到下次启动 |
| 409 | `instance_unverified` | 退避重试（可能是域名尚未生效） |
| 409 | `instance_conflict` | 同一组织里已有另一个实例占用该服务。保持现状，在管理页提示 |
| 410 | `deregistered` | Berth 已移除该提供方。禁用对应客户端，吊销其所有授权和令牌 |
| 5xx / 网络错误 | — | 退避重试 |

## 时机与幂等

- 每次进程启动并就绪后注册一次，此后每隔 `refresh_after` 秒（默认 6 小时）重新注册一次。
  失败时指数退避：5 秒起，最长 1 小时，带抖动。
- 注册在后台进行，永远不影响 `/_evumi/ready`、请求处理，也不影响 Berth 部署是否成功。
- Berth 以（组织，`instance_id`）为键 upsert，Evumi 以 `client_id` 为键 upsert。重试、重复部署、
  容器重建、蓝绿新旧容器同时注册，都会得到同一个结果。
- 客户端 ID 只由组织和实例决定，不随部署变化。Berth 轮换签名密钥时，通过 `jwks_uri` 同时发布新旧密钥，
  Evumi 按 HTTP 缓存语义重新获取，旧授权和令牌不受影响。

## 预览与隔离

- `BERTH_ENROLL_URL` 只注入生产环境。即使预览环境的服务拿到了地址，它的配置令牌也属于预览环境，
  Berth 会返回 `not_production`。
- 预览环境的 Evumi 不会成为受管提供方，也不会继承生产环境的客户端或授权。
- 一个 Berth 组织只能注册自己项目里的实例。站内实例只对同一组织可见；其他组织要用它，
  只能作为站外实例，按地址连接。

## 首次安装与已有实例

- **全新实例：** 注册在首次部署就绪后完成。第一个 owner 仍按模板说明创建。之后在 Berth 分析页选中该实例，
  owner 登录并同意，即完成团队关联。（可选增强见 Berth `PLAN.md` P4.7：由 Berth 生成首个 owner 的邀请链接。）
- **已有实例：** 把 app 和 analytics 的镜像换成支持注册的版本并重新部署（Berth 模板按摘要锁定镜像，
  `EVUMI_VERSION` 只起说明作用）。Berth 升级时会自动把已有的 Evumi
  服务标记为集成服务，见 Berth `docs/evumi-analytics/UPGRADE.md`。账号、团队、站点、数据和现有授权都不变。
  团队关联同样只能由 owner/admin 在同意页上完成，这就是保留下来的「最小 owner 关联流程」。
