# Report API v1（`/api/sdk/v1`）

SDK 读取报表的唯一入口。Evumi 自己的分析页面和宿主后台代理都调用它。它是现有
`ReportService` 卡片查询的版本化外壳：校验、范围限制和分析进程转发都沿用现有实现，
本文只冻结对外形状。

## 鉴权与访问主体

| 方式 | 适用 | 说明 |
|---|---|---|
| Evumi 会话 cookie | Evumi 自己的 Web（同源） | 访问主体为会话用户，权限等于现有成员、访客站点授权语义 |
| `Authorization: Bearer <access_token>` | 宿主后台 | 令牌必须由 [integration-oauth.md](integration-oauth.md) 签发，resource 为 `{APP_URL}/api/sdk`，scope 含 `reports:read`。访问主体为该令牌关联的集成授权 |

- 两种方式不能混用。请求带 Bearer 时忽略 cookie；带 cookie 的状态变更请求沿用现有 Origin 检查。
- 不开放跨源访问：不返回 `Access-Control-Allow-Origin`。浏览器里的外部宿主不能直接调用，
  只能经宿主后台代理。
- MCP 令牌（resource `/api/mcp`）和 Stats API 密钥都不能访问本接口，反之亦然。

服务端内部把两种主体统一为：

```ts
type ReportPrincipal =
  | { kind: "user"; userId: string }
  | { kind: "grant"; grantId: string; teamId: string; siteIds: string[]; scopes: string[] };
```

`ReportService.prepare` 改为接收 `ReportPrincipal`。对 `grant` 主体，站点访问条件是：
授权未撤销且未过期，`siteId ∈ siteIds`，并且 `site.team_id = teamId`。每次请求都实时重新检查，
撤销立即生效。不满足条件一律返回 404，不区分「不存在」和「无权限」。

## 通用约定

- 请求、响应均为 JSON；请求体上限 32 KiB。
- 响应头：`Cache-Control: private, no-store`，`Evumi-Api-Version: 1.<minor>`。
- 客户端可以发送 `Evumi-Sdk-Version: <semver>`，仅用于诊断，不参与鉴权。
- 错误：`{ "error": { "code": "...", "message": "..." } }`。`message` 可以直接展示，不含令牌或内部地址。

| code | HTTP | 含义 |
|---|---|---|
| `unauthorized` | 401 | 没有凭证、令牌过期或已撤销（宿主应先刷新一次令牌，仍失败则进入重新授权） |
| `insufficient_scope` | 403 | 令牌缺少所需 scope（例如创建站点没有 `sites:write`）。响应带 `WWW-Authenticate: Bearer error="insufficient_scope", scope="..."` |
| `not_found` | 404 | 站点不存在或不在授权范围内 |
| `invalid` | 400 | 参数不合法，带 `field` |
| `rate_limited` | 429 | 带 `Retry-After` |
| `unavailable` | 503 | 分析进程不可用或正在交接 |
| `unsupported_version` | 410 | 请求的主版本已下线 |

- 限流：按访问主体计数。初始值为每个集成授权每分钟 240 次查询（突发 60），P1 用真实仪表盘负载校准。
- 每个查询都绑定请求的取消信号：连接关闭或卡片被替换时，分析查询随之停止（沿用 `forRequest`）。

## 元数据与站点

### `GET /api/sdk/v1/meta`

不需要鉴权。

```json
{
  "instanceId": "evi_…",
  "name": "Evumi",
  "version": "0.3.0",
  "api": { "versions": ["1.0"], "deprecated": [] },
  "cards": ["overview", "metrics", "current-visitors", "breakdown", "goals", "properties", "property-values", "details"],
  "dimensions": ["source", "channel", "utm_source", "…", "event"],
  "limits": { "maxRangeDays": 366, "maxFilters": 12, "maxLimit": 100 }
}
```

SDK 用 `api.versions` 判断兼容性。服务端没有 `1.x` 时，SDK 显示「Evumi 版本过低」。

### `GET /api/sdk/v1/grant`

只接受 Bearer。宿主在完成授权后调用一次，用来确认授权内容：

```json
{
  "grantId": "ig_…",
  "instanceId": "evi_…",
  "team": { "id": "…", "name": "Acme" },
  "scopes": ["reports:read", "offline_access"],
  "sites": [{ "id": "…", "domain": "example.com", "timezone": "Asia/Shanghai" }],
  "approvedAt": "2026-11-04T08:00:00Z"
}
```

### `GET /api/sdk/v1/sites?domain=<host>`

列出访问主体可读的站点。带 `domain` 时按以下顺序计算 `match`：

1. `exact`：`sites.domain` 等于该主机名；
2. `alias`：`site_domains` 中有该主机名；
3. `parent`：去掉 `www.` 后相等。

不做模糊或相似度匹配。

```json
{
  "items": [{
    "id": "…", "domain": "example.com", "timezone": "Asia/Shanghai",
    "match": "exact",
    "dataStatus": "receiving",
    "lastEventDay": "2026-11-03"
  }]
}
```

`dataStatus` 取 `receiving`（最近 7 天有事件）、`stale`（更早有事件）或 `empty`。为减少泄露，
`lastEventDay` 只精确到天。

### `GET /api/sdk/v1/sites/{siteId}`

返回站点摘要和渲染筛选器所需的定义：`{ id, domain, timezone, goals: [{id, name}], features: {...} }`。

### `POST /api/sdk/v1/sites`（P5，需要 `sites:write`）

在授权所属团队中创建站点，或返回已有站点。

```json
{ "domain": "example.com", "timezone": "Asia/Shanghai", "externalRef": "berth:org_x:svc_y" }
```

- `externalRef` 是幂等键：同一客户端下相同的 `externalRef` 总是返回同一个站点（200），首次创建返回 201。
- 域名已被本团队的其他站点占用时返回 409 `conflict`，并附该站点 ID（如果它在授权范围内）。
  被其他团队占用时也返回 409，但不透露任何信息。
- 新建的站点自动加入当前授权的 `siteIds`。

### `GET /api/sdk/v1/sites/{siteId}/annotations`

列出授权站点的图表标注（`reports:read` 即可），按时间倒序：查询参数 `start`、`end`（UTC 毫秒，`[start,end)`）和
`limit`（1–1000，默认 100）。返回 `{ items: [{ id, timestamp, text, source, createdAt, updatedAt }], hasMore }`；
不包含添加者的成员名或密钥名。`text` 是纯文本，宿主必须转义显示。

### `POST /api/sdk/v1/sites/{siteId}/annotations`（需要 `sites:write`）

宿主平台在部署上线等时刻为授权站点添加标注。`siteId` 必须在授权的 `siteIds` 内，否则 404。

```json
{ "text": "Deployment 3f2a1c live", "timestamp": 1764000000000, "externalRef": "berth:deploy:3f2a1c" }
```

- `text` 去除首尾空白，单行 1–200 字符；`timestamp` 为 UTC 毫秒或带时区偏移的 ISO 8601，省略时取当前时间。
- `externalRef`（可选，≤200 字符）是同一客户端、同一站点内的幂等键：重试返回首次创建的标注（200），首次创建返回 201。
- 来源记录为 `integration` 和该 OAuth 客户端；控制台显示客户端名称。宿主不能通过 SDK 修改或删除标注，
  站点编辑者可在控制台修改或删除。每站最多 1000 条，超出返回 409 `conflict`。
- 令牌缺少 `sites:write`（或用会话 Cookie 调用）返回 403 `{"error":"insufficient_scope"}`。已授予 `sites:write`
  的现有授权无需重新同意即可使用此接口。
- 与其他宿主服务端调用一样，`GET`/`POST` 这两个路径带 Bearer 令牌时可不经 CDN 网关密钥直接到达源站
  （`origin-gateway.ts` 的 `serverCalls`）。

## 报表卡片

`POST /api/sdk/v1/sites/{siteId}/reports/{card}`

请求体是公共的报表范围（与 `@evumi/shared` 的 `validateReport` 一致）：

```ts
type ReportScope = {
  start: number;            // UTC 毫秒，含
  end: number;              // UTC 毫秒，不含；跨度 ≤ 366 天
  interval?: "minute" | "hour" | "day" | "month";
  includeImported?: boolean; // 默认 true
  filters?: ReportFilter[]; // ≤ 12 个，形状见 @evumi/shared ReportFilter
  // 比较期字段：沿用 overviewMetrics 现有字段，P0 在本节冻结确切名称
};
```

| card | 路径 | 额外字段 | 对应现有路由 |
|---|---|---|---|
| `overview` | `/reports/overview` | — | `/api/sites/:id/reports/overview` |
| `metrics` | `/reports/metrics` | — | `…/reports/metrics` |
| `current-visitors` | `/reports/current-visitors` | — | `…/reports/current-visitors` |
| `breakdown` | `/reports/breakdown/{dimension}` | `limit` 1–100、`offset`、`search`、`sort`、`direction` | `breakdownCardPaths[dimension]` |
| `goals` | `/reports/goals` | — | `…/reports/goals` |
| `properties` | `/reports/properties` | — | `…/reports/properties` |
| `property-values` | `/reports/property-values` | `property` | `…/reports/property-values` |
| `details` | `/reports/details/{pages\|events}` | 分页字段同上 | `…/reports/{pages,events}/details` |

- `dimension` 取 `@evumi/shared` 中 `dimensions` 的值，或 `prop:<key>`、`goal`。
- 响应体与现有路由完全相同（`DimensionReport` 等类型从 `@evumi/shared` 导出，供 SDK 引用）。
- 公开分享语义（`allowPublic`）不适用于本接口。

**v1 不包含**（继续只在 Evumi 原页面提供，见 [sdk.md](sdk.md#第一版范围)）：funnel、explore、
bots、sessions 明细与时间线、realtime activity、SEO。以后以小版本（`1.x`）追加。

## 版本策略

- 主版本放在路径里（`/api/sdk/v1`）。小版本只做加法：新增卡片、可选字段、响应字段。
  客户端必须忽略不认识的响应字段。
- 不兼容的变更只能出现在新主版本中。上一个主版本在新版发布后至少保留 12 个月或 6 个 Evumi
  小版本（取较长者），期间在 `meta.api.deprecated` 中列出。
- SDK 的 semver 主版本与它要求的最低 API 主版本一致：`@evumi/analytics-react@1` 需要 `api 1.x`。
  SDK 的小版本可以使用 `1.x` 的新卡片，但服务端缺失时必须优雅降级（隐藏该卡片），不能报错。
- 现有 `/api/sites/:id/reports/*` 路由在 Evumi Web 迁移到 SDK 之后，作为内部兼容路由保留一个小版本，然后删除。MCP 继续直接调用 `ReportService`，不受影响。
