# Host Contract v1

SDK（浏览器）与宿主后台之间的接口。SDK 只认这一份契约，不知道宿主是 Berth 还是别的应用。
宿主后台负责 OAuth、令牌保存和查询代理。浏览器与宿主之间的鉴权（cookie、CSRF 等）由宿主
自己的 `fetch` 处理，SDK 不参与。

## 基址与传输

宿主为每个绑定对象提供一个基址 `{base}`，例如：

- Berth：`/api/v1/orgs/{org}/services/{service}/analytics`
- 参考实现（`@evumi/analytics-host`）：由宿主在挂载路由时决定，例如 `/api/analytics/{siteKey}`

SDK 通过宿主传入的 `fetch(input, init)` 发请求。宿主在其中附加自己的 CSRF 头、凭证等。
所有请求和响应都是 JSON。

| 方法 | 路径 | 用途 | 宿主内最低权限（建议） |
|---|---|---|---|
| GET | `{base}` | 当前连接状态 | 读 |
| POST | `{base}/connect` | 发起授权，返回跳转地址 | 写 |
| POST | `{base}/bind` | 选择或更换站点 | 写 |
| DELETE | `{base}` | 解除本对象的绑定（不撤销连接） | 写 |
| POST | `{base}/reports/{card}` | 代理 Report API v1 卡片 | 读 |
| GET | `{base}/site` | 代理 `GET /sites/{bound}`（筛选器定义） | 读 |
| POST | `{base}/discover` | 可选：立即检测网站上已有的接入，返回新的 `HostState`（`capabilities.discover` 为 true 时可用） | 写 |
| POST | `{base}/collection` | 可选（P5）：`{enabled: boolean}`，开启或关闭由宿主负责的采集（`capabilities.enableCollection`） | 写 |

`{card}` 与 Report API 的卡片路径一一对应（`overview`、`metrics`、`breakdown/{dimension}`、
`details/pages` 等）。请求体是 `ReportScope`，宿主原样转发，但必须：

- 丢弃请求体中的 `siteId`/`site_id`，改用服务端的绑定；
- 只接受 Report API 已知的卡片路径，其他一律 404；
- 请求体上限 32 KiB，响应上限 2 MiB，上游超时 15 秒；
- 原样返回上游 2xx 的响应体，不缓存（`Cache-Control: no-store`）。

## 状态文档：`GET {base}`

```ts
type HostState = {
  contract: 1;
  status:
    | "ready"                  // 已绑定站点，可以查询
    | "needs_connection"       // 没有可用连接
    | "needs_site"             // 已连接，但还没绑定站点（匹配不唯一或没有 dataDomain）
    | "reauth_required"        // 连接失效（令牌被撤销、刷新失败、授权站点被移除）
    | "provider_unavailable";  // 实例不可达或版本过低，带 problem
  dataDomain: string | null;   // 宿主认定的当前网站，仅作提示
  providers: Provider[];       // 可选实例，已排好序，第一项为推荐项
  connection: Connection | null;
  binding: Binding | null;
  sites: SiteOption[];         // status 为 needs_site 时返回授权内的站点，并附匹配结果
  discovery: Discovery;
  capabilities: {
    customProvider: boolean;   // 是否允许「连接其他 Evumi」（填地址）
    manage: boolean;           // 当前用户能否连接、绑定、解绑
    discover: boolean;         // 是否支持 POST {base}/discover
    enableCollection: boolean; // 是否可以「开启网站分析」（P5）
  };
  collection: {                // 宿主负责的采集（P5）；宿主不支持时为 null
    mode: "off" | "self" | "host"; // self：网站自行接入；host：宿主注入
    state: "idle" | "pending" | "active" | "failed";
    problem: { code: string; message: string } | null;
  } | null;
  problem: { code: string; message: string } | null;
};

type Provider = {
  id: string;                  // 宿主内 ID
  name: string;                // 展示名，例如 "Evumi（analytics-prod）"
  url: string;                 // 实例地址（app_url）
  kind: "managed" | "external" | "discovered";
  trusted: boolean;            // 是否已建立客户端信任（受管已注册，或外部已注册）
  recommended: boolean;
  reason?: "only_one" | "existing_binding" | "discovered_on_site" | "managed_in_org";
};

type Connection = {
  id: string;
  providerId: string;
  team: { id: string; name: string };
  scopes: string[];
  status: "active" | "reauth_required";
};

type Binding = { site: { id: string; domain: string; timezone: string } };

type SiteOption = {
  id: string; domain: string; timezone: string;
  match: "exact" | "alias" | "parent" | null;
  dataStatus: "receiving" | "stale" | "empty";
};

type Discovery = {
  // 四种状态互不包含："发现接入" ≠ "已授权" ≠ "已收到数据"
  status: "unknown" | "discovered" | "authorized" | "receiving";
  candidates: { url: string; dataDomain: string | null; source: "script_tag" | "managed_site_match" }[];
  checkedAt: string | null;
};
```

`providers` 的排序规则（宿主负责，SDK 照此展示）：

1. 已有连接（本对象过去绑定过的，或同一宿主账户已经连接的）对应的实例；
2. 在本网站页面上发现的实例（`discovered_on_site`）；
3. 同一宿主账户内的受管实例；
4. 其他已注册的外部实例。

只有一项时，标记为 `recommended`，`reason=only_one`。

## 发起授权：`POST {base}/connect`

```ts
type ConnectRequest =
  | { providerId: string; scopes?: Scope[]; returnTo: string }
  | { url: string; scopes?: Scope[]; returnTo: string };        // 「连接其他 Evumi」
type Scope = "reports:read" | "sites:write";
type ConnectResponse = { authorizeUrl: string };
```

宿主必须：

1. 校验 `returnTo` 是宿主自身的相对路径（以 `/` 开头，不以 `//` 开头），否则返回 422；
2. 对 `url`：只接受 HTTPS；先抓取 `/.well-known/evumi`（出站请求要防 SSRF：拒绝内网、回环、
   链路本地和网格地址，不跟随重定向，限时 5 秒，响应上限 64 KiB），确认 `app_url` 与输入的源一致，
   再做动态注册，或复用已有注册；
3. 创建一次性授权事务：随机 `state`（只保存其哈希）、PKCE verifier（加密保存）、宿主用户、
   宿主账户、绑定对象、dataDomain、`returnTo`，10 分钟后过期；
4. 返回带 `evumi_site_hint=dataDomain` 的授权地址。

SDK 收到响应后执行 `window.location.assign(authorizeUrl)`，整页跳转，不使用弹窗或 iframe。

## 回调（宿主内部，不在 SDK 契约内）

回调由宿主后台处理。处理完成后，宿主把浏览器重定向回 `returnTo`，并附加一个只用于提示的参数：

```
{returnTo}?evumi_connect=connected|needs_site|cancelled|failed[&evumi_error=<code>]
```

SDK 启动时读取这个参数，显示对应提示，然后用 `history.replaceState` 把它从地址栏去掉。
这个参数不承载任何状态，SDK 总是以 `GET {base}` 返回的状态为准。

宿主在回调中必须做到（顺序不能变）：

1. 用 `state` 的哈希找到事务，确认未过期、未使用，并原子地标记为已使用；
2. 确认当前登录的宿主用户就是发起事务的用户；
3. 校验 `iss`，然后用 code、PKCE verifier 和客户端认证换取令牌；
4. 用新令牌调用 `GET /api/sdk/v1/grant`，确认 `instanceId` 等于提供方记录的实例；
5. 加密保存连接，然后自动绑定：授权站点中恰好一个 `exact`/`alias` 匹配 dataDomain，
   或授权里只有一个站点时，直接绑定；否则返回 `needs_site`；
6. 授权被拒（`error=access_denied`）时，返回 `cancelled`，不创建任何记录。

## 绑定：`POST {base}/bind`

```ts
type BindRequest = { siteId: string; connectionId?: string };
```

宿主用连接重新拉取 `GET /api/sdk/v1/grant`，确认 `siteId` 在授权范围内，然后写入绑定，返回新的 `HostState`。
同一个绑定对象同时只能有一个绑定。更换站点会覆盖旧绑定，并写入审计。

## 错误

格式为 `{ "error": { "code": "...", "message": "...", "field"?: "..." } }`。除宿主自己的通用错误码之外，
SDK 还能识别下列错误码：

| code | HTTP | SDK 行为 |
|---|---|---|
| `analytics_not_bound` | 409 | 回到 `GET {base}`，重新显示连接或选站点界面 |
| `analytics_reauth_required` | 409 | 显示「重新连接」入口（只在这种情况下显示） |
| `analytics_provider_unavailable` | 502 | 显示错误和重试按钮，不清除绑定 |
| `analytics_unsupported_version` | 502 | 提示升级 Evumi |
| `not_found` / `forbidden` | 404/403 | 显示无权限 |
| `rate_limited` | 429 | 按 `Retry-After` 退避 |

上游返回 `unauthorized` 时，宿主先刷新一次令牌再重试；仍然失败时，把连接标记为
`reauth_required`，并返回 `analytics_reauth_required`。

## 一致性测试

`packages/analytics-host/conformance/` 提供与语言无关的夹具（JSON 格式的请求、预期响应和断言），覆盖：

- 状态机：每种 `status` 至少一个场景；
- 越权：请求体带其他站点 ID、未知卡片、跨绑定对象；
- 回调：重放 `state`、换了用户、`iss` 不匹配、实例 ID 不匹配、拒绝授权；
- 令牌：过期后刷新成功、刷新失败转为 `reauth_required`；
- 发现：`providers` 的排序。

宿主实现要通过一个指向它的测试运行器（`bunx @evumi/analytics-host conformance --base …`）。
Berth 在 Go 测试中加载同一批夹具。

## 参考实现 `@evumi/analytics-host`

供 Node、Bun、Deno 或边缘环境的宿主使用：

```ts
import { createAnalyticsHost } from "@evumi/analytics-host";

const analytics = createAnalyticsHost({
  publicUrl: "https://app.example.com",
  callbackPath: "/api/analytics/callback",
  storage,                       // 宿主实现：事务、提供方、连接、绑定的持久化接口
  seal, unseal,                  // 宿主实现：加密与解密（令牌只经这两个函数落盘）
  authorize: async (req, action, bindingKey) => {/* 宿主自己的鉴权，返回 { userId, accountId } */},
  providers: async (accountId) => [{ url: "https://evumi.example.com", name: "Evumi" }],
});

// Hono / Next.js Route Handler / Express 适配器
app.route("/api/analytics", analytics.hono());
```

参考实现不保存任何东西到浏览器，也不读取 `process.env` 中的客户端密钥以外的任何值。
`examples/minimal-host` 里有一个最小的完整宿主：Vite 前端加 Hono 后端，配 SQLite 存储，
演示从填地址到展示的全过程。
