# `@evumi/analytics-react`

单站点分析的 React 组件，以及连接向导。Evumi Web 和 Berth Web 用的是同一个包。
它与 `@evumi/tracker` 职责不同：tracker 负责采集，本包负责展示和连接体验。

## 包与入口

| 入口 | 内容 | 体积预算（gzip，不含 React） |
|---|---|---|
| `@evumi/analytics-react` | `EvumiProvider`、`EvumiAnalytics`、基础卡片、状态 hook、客户端工厂 | 首屏 ≤ 70 KB |
| `@evumi/analytics-react/connect` | 连接向导：`ConnectionGate`、`ProviderPicker`、`SitePicker`、`ReconnectBanner` | ≤ 15 KB |
| `@evumi/analytics-react/styles.css` | 作用域样式 | ≤ 25 KB |
| 懒加载块 | 地图（d3-geo 与地理数据）、明细表、日期选择器弹层 | 按需加载，不计入首屏 |

- `peerDependencies`：`react`、`react-dom` `^19.0.0`、`@tanstack/react-query` `^5`
  （Evumi 和 Berth 都已经在用 v5）、`get-nonce`（见 [CSP 与静态资源](#csp-与静态资源)）。
  不打包 React，也不引入 Preact。
- 内部依赖 `@evumi/ui`、`@evumi/data-table` 和 Radix，在构建时打进包里并 tree-shake。宿主不需要安装它们。
- ESM 加类型声明，`sideEffects` 只标注 CSS。每个入口文件带 `"use client"`。
- 体积预算由 CI 检查（`bun run sdk:size`），超出预算时构建失败。数值在 P1 实测后写回本表。

## 接入示例

### Berth（宿主后台已实现 Host Contract）

```tsx
import { EvumiProvider, EvumiAnalytics, createHostClient } from "@evumi/analytics-react";
import "@evumi/analytics-react/styles.css";

const client = createHostClient({
  base: `/api/v1/orgs/${org}/services/${service}/analytics`,
  fetch: berthFetch,              // 宿主自己的 fetch，负责附加 X-Berth-CSRF
});

<EvumiProvider client={client} locale={locale} theme={theme}>
  <EvumiAnalytics dataDomain={productionDomain} />
</EvumiProvider>;
```

`EvumiAnalytics` 在 `client` 是 `HostClient` 时，会自动用 `ConnectionGate` 包住报表：
状态为 `ready` 时直接展示，否则依次展示实例选择、地址输入、站点选择或重连入口。
宿主不需要编写任何连接逻辑。

### Evumi 自身（会话已登录、站点已知）

```tsx
import { EvumiProvider, EvumiAnalytics, createSessionClient } from "@evumi/analytics-react";

const client = createSessionClient({ base: "/api/sdk/v1", siteId: site.id });
const [state, setState] = useEvumiUrlState(); // Evumi 自己把状态绑定到 TanStack Router 与 nuqs

<EvumiProvider client={client} locale={getLocale()} queryClient={queryClient}>
  <EvumiAnalytics state={state} onStateChange={setState}
    slots={{ toolbarEnd: <EvumiOnlyMenu />, sectionLinks: evumiDetailLinks }} />
</EvumiProvider>;
```

`SessionClient` 没有连接流程，不会出现连接向导。

### 最小 React 宿主

见 `examples/minimal-host`：Vite 前端加 Hono 后端（`@evumi/analytics-host`）。

## API

### `EvumiProvider`

| prop | 类型 | 说明 |
|---|---|---|
| `client` | `HostClient \| SessionClient` | 数据与连接来源 |
| `locale` | `"zh-CN" \| "en" \| …` | 默认 `en`。语言包按语言懒加载 |
| `theme` | `"light" \| "dark" \| "system" \| ThemeTokens` | `ThemeTokens` 覆盖 `--evumi-*` 变量 |
| `density` | `"comfortable" \| "compact"` | 尺寸 |
| `queryClient` | `QueryClient` | 可选。不传时 SDK 自建一个，独立作用域，不污染宿主缓存 |
| `timeZone` | `string` | 可选，覆盖站点时区的展示 |

### `EvumiAnalytics`

| prop | 说明 |
|---|---|
| `state` / `onStateChange` | 受控的 `ReportState`。不传时内部管理 |
| `initialState` | 非受控时的初始状态，默认 `{ range: { preset: "28d" } }` |

```ts
type ReportState = {
  range: { preset: "today" | "24h" | "7d" | "28d" | "month" | "12mo" | "all" } | { start: string; end: string };
  interval?: "minute" | "hour" | "day" | "month";
};
```

### 报表内容

报表只包含概览指标与趋势、Pages、Channels、Countries、Browsers 四个明细表，以及底部的「Open in Evumi」链接。
该链接只在 `HostClient` 且已绑定站点时显示，指向已连接 Evumi 中的同一站点，并带上相同的时间范围：每个 `range.preset` 都是 Evumi 自己的 `period`，起止规则与 Evumi 一致（`7d`、`28d` 为截至昨天的整天，`12mo` 从 11 个月前的月初开始）；自定义日期以 `period=custom&from&to` 传递。`all` 受 Report API 366 天上限约束，最多回看 365 天，而 Evumi 的 `all` 不设上限。
目标、属性、明细、筛选和对比不在 SDK 范围内，请在 Evumi 中查看。

### 客户端工厂

```ts
createHostClient({ base, fetch? }): HostClient        // Host Contract v1
createSessionClient({ base, siteId, fetch? }): SessionClient  // Report API v1，同源 cookie
interface ReportClient { query<C extends Card>(card: C, scope: ReportScope, opts: { signal: AbortSignal }): Promise<CardResult<C>>; site(): Promise<SiteSummary> }
interface HostClient extends ReportClient { state(): Promise<HostState>; connect(req): Promise<{ authorizeUrl }>; bind(req): Promise<HostState>; unbind(): Promise<HostState> }
```

宿主也可以自己实现这些接口，例如在测试中注入假数据。

## 样式隔离

- Tailwind v4 使用 `prefix(ev)` 编译，所有规则都放在 `@layer evumi` 中，并限定在 `.evumi-root` 之下。
  不包含 preflight（基础重置），只对根节点内部做必要的局部重置。
- 颜色、圆角、字体都用 `--evumi-*` 变量，默认值取自 Evumi 设计系统。宿主可以通过 `theme` 覆盖，
  也可以直接设置这些 CSS 变量。
- Radix 弹层的 portal 挂载到 `EvumiProvider` 内部的容器上（容器仍在 `.evumi-root` 内），
  因此样式不会泄漏到宿主，也不受宿主全局样式影响。
- 不使用 Shadow DOM：它和 portal、宿主字体以及无障碍工具的兼容成本太高。
- 验证方法：在一个带有激进全局 CSS（`* { all: revert }`、`button` 全局样式）的宿主中做截图对比。

## CSP 与静态资源

宿主可能使用严格的 CSP。Berth 面板就只允许 `style-src 'self'` 加 nonce，以及
`style-src-attr 'unsafe-inline'`。因此 SDK 遵守以下约定：

- 不在运行时注入 `<style>` 元素，不使用 CSS-in-JS。所有样式都来自 `styles.css`。React 的 `style`
  属性只用于图表尺寸这类动态值（属于 `style-src-attr`）。
- Radix 滚动锁需要注入一个 `<style>`，它通过 `get-nonce` 取得 nonce。`get-nonce` 和
  `react-style-singleton` 声明为 peer/external 依赖，不打包进 SDK，以便与宿主共用同一个实例
  （Berth 已在 `web/src/lib/csp.ts` 中调用 `setNonce`）。`EvumiProvider` 另外提供 `nonce`
  prop，作为宿主没有使用 `get-nonce` 时的退路。
- 品牌图标、国旗和地图数据随包分发，通过 `new URL("./assets/…", import.meta.url)` 引用，
  由宿主的打包工具输出为同源静态资源。不从 Evumi 实例或第三方站点加载图片（Evumi 现有实现中的
  `/icons/brands/…` 绝对路径在迁移时要改掉）。
- SDK 只请求宿主给出的同源地址，`connect-src 'self'` 即可满足。

## 加载与 SSR

- 宿主应把分析页做成懒加载路由。SDK 本身也把地图、明细和日期弹层拆成按需加载的块。
- 模块顶层不访问 `window`、`document` 或 `localStorage`。在服务端渲染时，组件输出骨架屏，
  数据请求放到客户端进行。
- SDK 不写任何浏览器存储。偏好设置（例如卡片标签页）只保存在内存中，或由宿主通过 `onStateChange` 持久化。

## 第一版范围

**包含：** 概览指标与比较、趋势图、实时在线人数、来源（含渠道、UTM）、页面（含入口页、退出页）、
地区（国家、省、市和地图）、设备（浏览器、系统、设备）、事件、目标、自定义属性、筛选、时间范围、
每张卡片的「查看全部」明细（页面、事件）、空状态、错误状态、加载状态，以及完整的连接向导。

**不包含（继续只在 Evumi 原页面提供）：** 漏斗（Funnels）、Explore、实时活动流、会话明细与时间线、
SEO、机器人报表、导入、公开分享设置、站点设置与团队管理。在 Evumi 中，这些入口通过 `slots.sectionLinks`
挂在 SDK 页面上，行为不变。以后按 Report API `1.x` 的节奏逐个迁入 SDK。

## Evumi 的迁移方式

逐步替换，不长期维护两套实现：

1. 把 `features/reports/*` 和 `site-screen.tsx` 中属于第一版范围的卡片，逐个移到 `packages/analytics-react`。
   每移动一张，`apps/web` 就立即改为从包中引用它，并删除原来的实现。
2. 路由状态通过 `state` 和 `onStateChange` 注入（`useEvumiUrlState` 留在 `apps/web` 中），
   SDK 内部不依赖 TanStack Router 或 nuqs。
3. i18n 改为由 SDK 自带语言包。Evumi 的 paraglide 消息中属于这些卡片的条目，迁移到 SDK 的消息目录，
   并保持同一套编译流程。
4. 数据请求从 `/api/sites/:id/reports/*` 改为 `/api/sdk/v1/...`，响应形状不变。
5. 每移一批卡片，都用现有的报表测试和视觉对比（移动端与桌面端）确认行为一致。

## 版本与发布

- 版本与 Evumi 同步发布，但单独打 tag：`analytics-react@x.y.z`。
  主版本对应 Report API 主版本，见 [report-api-v1.md](report-api-v1.md#版本策略)。
- Berth 在 `web/package.json` 中锁定精确版本，升级走正常的依赖升级 PR。
- 每个版本的 CHANGELOG 都标出它需要的最低 `api 1.x` 小版本，以及新增卡片和破坏性变更。
