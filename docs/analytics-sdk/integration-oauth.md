# 集成 OAuth 与授权模型

宿主后台以 OAuth 2.1 机密客户端的身份，代表宿主账户（例如一个 Berth 组织）读取 Evumi 报表。
本文复用现有 Better Auth oauth-provider（`packages/auth/src/server.ts`）及其 `oauthClient`、
`oauthResource`、`oauthClientAssertion` 等表，在其上补齐 SDK 所需的资源、scope、客户端类型
和团队级授权。现有 MCP 授权（resource `/api/mcp`、`mcp_grants`、`team_mcp_grants`）
保持不变，两者的令牌不能互用。

## 发现文档：`GET /.well-known/evumi`

不需要鉴权，可以缓存 5 分钟。宿主用它判断一个地址是不是 Evumi，以及它支持哪些能力。

```json
{
  "instance_id": "evi_…",
  "issuer": "https://analytics.example.com/api/auth",
  "app_url": "https://analytics.example.com",
  "sdk_api": { "base": "https://analytics.example.com/api/sdk/v1", "versions": ["1.0"] },
  "oauth": {
    "authorization_server": "https://analytics.example.com/.well-known/oauth-authorization-server/api/auth",
    "resource": "https://analytics.example.com/api/sdk",
    "scopes": ["reports:read", "sites:write", "offline_access"],
    "registration": { "dynamic": true, "token_endpoint_auth_methods": ["client_secret_basic", "private_key_jwt"] }
  },
  "enrollment": { "hosts": ["berth"] }
}
```

- `instance_id` 在首次启动时生成，保存在控制库表 `instance_identity` 中，此后不再变化。
  重建容器、蓝绿部署、升级版本都不影响它。
- `app_url` 必须等于 `APP_URL`。宿主访问的地址与 `app_url` 的源（origin）不一致时，
  宿主必须拒绝，防止被引导到别的实例。
- 受管注册需要额外证明实例身份时，本文档在 `?enrollment_nonce=` 参数下返回实例签名，
  见 [host-enrollment.md](host-enrollment.md#实例证明)。

## 资源与 scope

| 项 | 值 |
|---|---|
| Resource（RFC 8707） | `{APP_URL}/api/sdk` |
| `reports:read` | 读取授权站点的 Report API v1 |
| `sites:write` | 在授权团队中创建站点（P5），并为授权站点添加图表标注。必须单独勾选同意，绝不默认授予 |
| `offline_access` | 签发刷新令牌 |

- 访问令牌 1 小时有效，不透明，由 provider 哈希保存。
- 刷新令牌每次使用都轮换，最长 90 天不使用即过期（MCP 仍为 30 天）。宿主后台定期刷新，
  使连接长期有效。检测到刷新令牌被重放时，整个令牌链连同所属授权一起失效。
- 令牌必须带 resource。不带 resource 的令牌，或 resource 为 `/api/mcp` 的令牌，访问 Report API 一律 401。

## 客户端类型

| 类型 | 如何注册 | 客户端认证 | `client_name` 可信度 |
|---|---|---|---|
| 受管宿主客户端 | 受管注册（[host-enrollment.md](host-enrollment.md)），Evumi 主动写入 | `private_key_jwt`，`jwks_uri` 指向宿主 | 可信：由宿主身份确认，例如「Berth · Acme 组织」 |
| 外部宿主客户端 | RFC 7591 动态注册 | `client_secret_basic`（默认），宿主提供 `jwks_uri` 时可用 `private_key_jwt` | 不可信：同意页突出显示回调地址的源 |

外部宿主做动态注册时，需满足以下条件，否则返回 400：

- `grant_types` 为 `["authorization_code","refresh_token"]`，`response_types` 为 `["code"]`；
- `redirect_uris` 只能是 HTTPS，开发环境允许 `http://localhost`。回调地址按完整字符串精确匹配；
- `scope` 只能是 `reports:read sites:write offline_access` 的子集；
- `software_id` 为 `evumi-analytics-host`，用来与 MCP 的公共客户端区分；
- 每个来源 IP 每小时最多注册 20 次。注册本身不带任何权限，30 天内没有被同意过的客户端会被清理。

建议宿主为每个宿主账户各注册一个客户端（Berth 即每个组织在每个实例上一个），这样撤销和审计都按账户隔离。

## 授权请求

标准授权码流程，参数如下：

| 参数 | 要求 |
|---|---|
| `response_type=code`、`client_id`、`redirect_uri`、`scope`、`state` | 必填 |
| `code_challenge`、`code_challenge_method=S256` | 必填，机密客户端也一样 |
| `resource={APP_URL}/api/sdk` | 必填 |
| `evumi_site_hint` | 可选，宿主的 dataDomain，只用于在同意页预选站点 |
| `prompt=consent` | 可选，强制重新显示同意页（例如追加 `sites:write`） |

授权响应带 `iss`（RFC 9207），宿主必须校验它等于发现文档中的 `issuer`。

## 同意页

在现有 `/oauth/consent` 上扩展。当请求的 resource 是 SDK 时：

1. **选择团队。** 只列出当前用户为 owner 或 admin 的团队。用户在任何团队都不是 owner/admin 时，提示其请团队管理员来授权。
2. **按域名确定站点。** 宿主带 `evumi_site_hint`（服务的域名）时，站点不由用户挑选：用与
   [`GET /sites?domain=`](report-api-v1.md#get-apisdkv1sitesdomainhost) 相同的规则（唯一精确、
   唯一别名、去掉 `www.` 后唯一）在用户管理的团队中找到那一个站点，只授权它，团队随之确定；
   服务端拒绝其他站点。找不到时：申请了 `sites:write` 则让用户选团队并勾选 `sites:write`，
   授权从零个站点开始，由宿主创建该域名的站点；否则不能批准，提示先在 Evumi 中添加站点。
   不带提示的宿主才列出团队站点让用户勾选。
3. **展示宿主。** 受管客户端显示可信名称；外部客户端显示「回调到 `https://berth.example.com`」，名称只作为辅助信息。
4. **展示 scope。** `sites:write` 单独一行，带警示说明「允许该宿主在此团队中创建站点」。
5. **说明可见范围：** 「批准后，该宿主中有权查看对应服务的成员都能看到所选站点的报表。」

## 集成授权记录

```sql
CREATE TABLE integration_grants (
  id TEXT PRIMARY KEY,                 -- ig_…
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  client_id TEXT NOT NULL REFERENCES oauthClient(clientId) ON DELETE CASCADE,
  site_ids TEXT NOT NULL,              -- JSON 数组，必须都属于 team_id
  scopes TEXT NOT NULL,
  approved_by TEXT REFERENCES user(id) ON DELETE SET NULL,
  approved_at INTEGER NOT NULL,
  revoked_at INTEGER,
  last_used_at INTEGER,
  UNIQUE(team_id, client_id)
);
```

- 同一客户端对同一团队再次授权时，更新这条记录（站点和 scope 取本次选择），不新增记录。
- 令牌通过 provider 的 `referenceId` 关联 `integration_grants.id`。Report API 先通过
  `requireActiveAccessToken` 校验令牌，再按 `referenceId` 加载授权，组成 `ReportPrincipal`。
- 站点被删除或移出团队时，读取路径会自然过滤掉它；同时异步清理 `site_ids`。
- 团队被删除时，授权级联删除，令牌也随之失效。
- 批准人离开团队时授权仍然有效（团队级语义）。批准人账号被删除时，provider 会级联删除其令牌，
  宿主随后得到 `invalid_grant`，进入重新授权。团队设置页会提示「批准人已不在团队」，便于管理员复核。

## 管理与撤销

- 团队设置 → 集成：列出授权（宿主名称、回调源、站点、scope、批准人、最近使用时间），
  owner/admin 可以修改站点或撤销。撤销时设置 `revoked_at`，并吊销该授权下所有访问和刷新令牌，立即生效。
- 宿主可以调用 RFC 7009 `revoke` 撤销自己的刷新令牌。最后一个令牌被撤销时，授权自动标记为撤销。
- 所有授权变更写入审计日志，日志中不含令牌。

## 宿主的职责

Evumi 无法知道宿主内部谁能看到数据。宿主必须保证：

- 令牌只保存在服务端，加密存放，不进入浏览器、URL 或日志；
- 只在已绑定的站点上代理查询，服务端固定站点 ID，忽略客户端传来的站点；
- 只有在宿主内对绑定对象有读权限的用户才能触发查询；
- 断开连接或删除宿主账户时，撤销令牌。

## Better Auth 能力核验（P0 关口）

以下能力必须在 P0 用 pinned 版本（1.7.7）跑通原型，任何一项不支持时采用右栏的退路：

| 能力 | 退路 |
|---|---|
| 同一个 provider 下多个 resource，scope 按 resource 区分 | 用 scope 区分：Report API 只接受带 `reports:read` 的令牌，MCP 只接受带 `analytics:read` 的令牌，并且禁止同一客户端同时申请这两种 scope |
| `private_key_jwt` 加 `jwks_uri` | 受管客户端也改用 `client_secret_basic`：密钥由 Evumi 生成，在注册应答中通过受信通道交给宿主 |
| 令牌 `referenceId` 可由同意流程写入 | 新增 `integration_grant_tokens(token_id, grant_id)` 映射表，在签发令牌的钩子里写入 |
| 动态注册时按 `software_id` 应用不同规则 | 新增独立的注册端点 `/api/sdk/register`，内部调用 provider API |
| 刷新令牌按 resource 设置不同 TTL | 统一延长为 90 天，MCP 的 30 天上限改在 `team_mcp_grants.expires_at` 上执行 |
