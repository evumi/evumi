# Evumi 分析 SDK 与宿主集成

状态：设计稿（2026-11-04），尚未实现。本目录下的契约以 Evumi 仓库为准，Berth 仓库的
`docs/evumi-analytics/` 只描述 Berth 一侧的实现，并引用这里的契约。

## 目标

把 Evumi 的单站点分析界面抽成可供外部使用的 React SDK。Evumi 自身和 Berth 都通过这套 SDK
展示分析。宿主（例如 Berth）可以把某个服务的分析交给两类 Evumi 实例之一：

- **站内实例**：部署在同一个 Berth 组织里的 Evumi（受管实例）。部署时自动建立宿主信任，
  用户在 Berth 里选中它，经 OAuth 登录、选站点并同意后即可查看，不需要填地址。
- **站外实例**：任意 Evumi（自托管或他处托管）。用户填地址，宿主后台动态注册 OAuth 客户端，
  其余流程与站内相同。

两类实例的读取权限都只来自一次 OAuth 授权。部署关系和页面上发现的脚本只用来给出候选，
不授予任何数据访问权限。

## 组成

```
┌──────────── 浏览器 ────────────┐       ┌──── 宿主后台 ─────┐       ┌──────── Evumi ────────┐
│ @evumi/analytics-react          │       │ Host Contract v1   │       │ /.well-known/evumi     │
│  报表组件 ──┐                    │       │  GET  state        │       │ OAuth（授权、令牌、DCR）│
│  连接向导 ──┴─ HostClient ──────┼─────→ │  POST connect      │ ────→ │ Report API v1          │
│                                  │ cookie│  POST bind         │ Bearer│  /api/sdk/v1/...       │
│  （Evumi 内部：SessionClient ───┼───────┼────────────────────┼─────→ │  会话 cookie）          │
└──────────────────────────────────┘       │  POST reports/:card│       │ 受管注册（Berth）       │
                                           └────────────────────┘       └────────────────────────┘
```

| 契约 | 文档 | 谁实现 | 谁调用 |
|---|---|---|---|
| Report API v1 | [report-api-v1.md](report-api-v1.md) | Evumi | SDK（Evumi 内部）、宿主后台代理 |
| 集成 OAuth 与授权模型 | [integration-oauth.md](integration-oauth.md) | Evumi | 宿主后台 |
| Host Contract v1 | [host-contract.md](host-contract.md) | 宿主后台（Berth、`@evumi/analytics-host`） | SDK |
| 受管实例注册 | [host-enrollment.md](host-enrollment.md) | Berth（服务端）、Evumi（客户端） | Evumi 启动流程 |
| SDK 包与组件 | [sdk.md](sdk.md) | Evumi | Evumi Web、Berth Web、任意 React 宿主 |
| Evumi 侧实施计划 | [plan.md](plan.md) | — | — |

跨项目的总计划（P0–P5、验收与测试）在 Berth 仓库 `docs/evumi-analytics/PLAN.md`。

## 已定的设计决策

1. **只有一种授权：OAuth 授权码 + PKCE，由宿主后台作为机密客户端完成。** 站内与站外的区别
   只在客户端如何注册：站内由部署注册预先建立，站外用动态注册。SDK 永远拿不到令牌。
2. **授权属于团队，不属于个人。** 只有团队 owner/admin 才能批准。批准后生成一条
   `integration_grant`（团队、站点、scope、宿主），在团队设置里可见、可撤销。批准人后来离开
   团队，这条授权不会因此失效；批准人账号被删除时，令牌随之失效，需要重新授权。
3. **数据读取复用现有 `ReportService`。** 不另造查询语言。Report API v1 是现有卡片路由的
   版本化外壳，鉴权从「用户」扩展为「访问主体」（会话用户或集成授权）。
4. **SDK 不认识 Berth。** SDK 只认 Host Contract。Berth 用 Go 实现它，其他宿主可以用
   `@evumi/analytics-host`（Node）实现，两边共用一致性测试夹具。
5. **dataDomain 只是匹配提示。** 它用于预选站点和自动绑定，不参与鉴权。宿主代理在服务端
   固定已绑定的站点。
6. **报表连接与网站采集是两种能力。** 读取需要 `reports:read`，创建站点需要单独同意
   `sites:write`。采集注入由宿主负责（Berth Edge），不属于 SDK。

## 术语

| 术语 | 含义 |
|---|---|
| 实例（instance） | 一个 Evumi 部署，以 `instance_id`（`evi_…`，首次启动生成并持久化）标识，不随版本或容器变化 |
| 宿主（host） | 嵌入 SDK 的应用，例如 Berth。宿主账户指宿主里的租户，例如 Berth 组织 |
| 提供方（provider） | 宿主记录的一个可用 Evumi 实例：`managed`（站内）或 `external`（站外） |
| 连接（connection） | 宿主保存的一次 OAuth 授权结果（加密的刷新令牌和对应的 Evumi 团队） |
| 绑定（binding） | 宿主的一个对象（Berth：服务的生产环境）到一个 Evumi 站点的固定映射 |
| 集成授权（integration grant） | Evumi 一侧对某个客户端在某个团队、某些站点上的授权记录 |
