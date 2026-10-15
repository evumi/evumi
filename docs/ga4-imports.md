# Google Analytics 4 历史导入

更新：2026-10-16。入口为站点设置 → 集成 → Google Analytics 4，也可从历史导入的 Google Analytics 标签进入。授权、资源选择、日期预览、后台分页、重试、校验、发布、撤销及历史主报表合并已经实现。两业务站 10 月 14–15 日真实 GA4 导出已通过正常队列发布并对账，使用的是旧实例已有 Google 授权。**新实例内完整的浏览器 Google 授权与导入流程仍未完成端到端验收**；不能用本次服务端迁移代替此项验证。

## 使用流程

1. 实例管理员在现有 Google OAuth Web 应用中启用 Analytics Admin API 和 Analytics Data API。配置 `GOOGLE_CLIENT_ID`、`GOOGLE_CLIENT_SECRET`，并用 `openssl rand -base64 32` 生成独立 `TOKEN_ENCRYPTION_KEY`。保存该密钥，丢失后必须重新授权。
2. Google 应用回调设置为 `<APP_URL>/api/integrations/google/callback`，须与实例地址精确一致。与 SEO 共用 Google 应用配置，但分别保存授权、资源和连接状态；连接或断开 GA4 不覆盖 Search Console。
3. 站点所有者或团队管理员点击连接，在 Google 页面授权 `analytics.readonly`。应用使用 PKCE、单次 state 和离线访问；state 绑定当前用户、站点与用途。
4. 选择账户下的 GA4 资源。读取资源时区和可用日期，选择已结束的完整日期；预览资源中主要主机名、与当前站点的时区差异和历史冲突。
5. 明确确认将**整个 GA4 资源**导入当前站点。一个资源可能覆盖多个网站或应用，当前不会自动按当前域名筛选。
6. 后台下载完成后，导入记录进入原有校验流程。查看日期、行数、质量提示及冲突，再点击发布。可在记录中重试失败任务、查询历史汇总或撤销已发布导入。

未配置应用时显示配置说明，不跳转无效授权地址。查看权限不能发起授权或导入。授权成功或取消后返回集成页的 GA4 流程，取消时显示提示。任务创建后打开历史导入的 Google Analytics 标签，查看仅属于 GA4 的导入记录；CSV 与 CE 有各自的入口及记录。

## 数据链路

```mermaid
flowchart TD
    UI[Google 授权 / 资源与日期预览] --> DB[SQLite 导入记录 + outbox]
    DB --> Q[BullMQ GA4 下载队列]
    Q --> A[App 下载任务 / 全局并发 1]
    A --> G[Google Admin API / Data API]
    G --> D[固定排序 / 按日分页 / 每页 5000 行]
    D --> C[CSV 暂存 + 完整日期检查点]
    C --> M[校验文件摘要 / 原子发布 manifest]
    M --> O[SQLite import-csv outbox]
    O --> W[唯一 analytics 进程]
    W --> S[DuckDB 暂存校验]
    S --> P[发布预览 / 冲突复核]
    P --> H[历史汇总 / 概览 / 趋势 / 兼容排行与目标]
```

下载任务在 app 进程中运行，以便使用 SQLite 中的授权与权限；它不打开 DuckDB。只有 analytics 进程解析暂存文件、校验与写入团队数据库。Redis 任务只包含导入 ID、站点 ID、团队 ID；校验任务额外包含 manifest 摘要，不含 token、密码或任意客户端文件路径。

## 导入范围与口径

| 报表 | 来源维度 | 指标/限制 |
|---|---|---|
| 每日总览 | 日期 | totalUsers、sessions、screenPageViews；跳出数由 sessions − engagedSessions 计算 |
| 来源与广告系列 | 来源、渠道、medium、campaign、content、Google Ads keyword | 保留渠道，不猜测缺失的 UTM source 或 referrer |
| 页面 | hostname、pagePath | 用户、访问、浏览、参与时长；缺失指标保持未知 |
| 入口页 | landingPage | 用户、入口访问、浏览、跳出、参与时长 |
| 自定义事件 | eventName、linkUrl | 排除 page_view/session_start/first_visit/user_engagement；下载与外链事件映射为兼容名称 |
| 地域 | countryId、region、city | GA4 城市名称可查询；Plausible 数字城市 ID 的统一仍待完成 |
| 设备 / 浏览器 / 系统 | deviceCategory、browser、operatingSystem、operatingSystemVersion | 保留源字段；未提供的浏览器版本不伪造 |

没有出口页面报表，没有可还原的逐用户事件序列。因此导入结果不能用于顺序漏斗、访问路径、实时或原始会话明细。Google 的用户、参与会话和参与时长定义与 Plausible 不同；多日访客按每日结果相加，不声称跨日去重。页面时间字段来自参与时长，不能视为精确的 Plausible 停留时长。

Google metadata 与 checkCompatibility 在下载前检查九种字段组合。响应中的隐私阈值、采样比例、高基数 `(other)` 聚合、指标权限限制、截断和空结果原因会累计保存，在导入记录和发布预览提示。质量提示不能恢复 Google 未返回的数据。

历史主报表仅合并来源时区匹配的完整日，继续使用 [历史导入说明](plausible-imports.md) 中的覆盖规则。跨表筛选、缺少分母等情况明确排除或显示「—」，不填零补齐。发布前再次检查当前原生数据和已发布历史，避免下载期间新出现的冲突。

## 恢复与资源边界

- 单次日期范围最多十年，仅接受已结束的来源日；单页 5000 行，单个 Google JSON 响应最多 16 MiB。单任务全部 CSV 最多 512 MiB / 1000 万行。实例最多 20 个未移除导入、团队最多 10 个。
- 所有 Google 下载 worker 共享 BullMQ 全局并发 1。网络/服务临时错误自动退避，配额错误遵守 Retry-After（最多一小时），最多五次尝试；失败后可手动重试。无权限、失效授权或校验错误不会不断自动重试。
- 每页使用全部维度的固定排序。分页总数变化、不完整分页、相邻重复维度、来源日期或时区改变会停止当前下载。Google API 没有提供数据库快照，这些检查不能证明历史在整个下载期间绝对不变。
- 只有完整一天写入并 fsync 后才提交 SQLite 检查点。重试会截断未完成日期的字节，重新下载该日；已经完成的日期不会再次追加。完成各文件后校验大小与摘要，再通过同一 SQLite 事务切换到校验队列。
- 断开或重新授权会使旧连接 ID 失效，任务后续请求被拒绝。重新授权后由管理员明确点击重试，任务才使用新连接继续。每次请求前后都检查站点管理员权限与连接 ID。
- 这是日级恢复，不是精确分页续传。近期 GA4 日期会修订；需要重取整个区间时先撤销原导入，再创建新任务。已发布记录不会自动同步 Google 后续修订。
- 本轮测试覆盖受控网络失败后的恢复和真实 Redis 退避；实际进程 SIGKILL、磁盘满、Google 长时配额与大文件峰值内存仍需专项验收。

## 本地验证

`apps/server/src/services/ga4.test.ts`：四项测试、45 次断言，覆盖授权隔离、资源分页、401 刷新、管理员权限、连接变化、区间冲突、中断当天替换恢复、队列无 token、真实 DuckDB 发布/合并/撤销及 UInt64 精度。Google 响应使用明确的测试 fixture，未冒充真实外部访问。

`packages/queue/src/ga4.test.ts`：独立 Redis 容器一项测试、五次断言，验证跨两个 worker 的全局并发、429 延迟、401 手动重试和仅含 ID 的队列载荷。容器已清理。完整单元运行 58 项通过、393 次断言；受环境控制的队列/HTTP 测试单独运行。

重新部署后的四项 HTTP 集成通过，54 次断言，确认旧采集和 CSV 历史链路未退化。GA4 未配置入口、取消提示及弹窗在真实 Chrome 1440px / 390px / 320px 检查；完整的已连接资源选择和真实导入页面仍需 Google 应用配置后的浏览器验收。

## 迁移期间与原生采集重叠（v0.1.8）

普通界面的导入仍拒绝与原生事件重叠。管理员执行迁移时，可在服务层
`ImportService.action(userId, siteId, id, "preview" | "publish", analytics,
{ nativePolicy: "preserve-sequences" })` 明确选择 GA4 汇总优先。
这是受权限检查的运维接口选项，当前尚未提供普通 UI 开关。

- 只允许已完成的 `ga4:properties/<数字 ID>` 来源；每个维度文件必须匹配一个
  overview 文件的完整日期区间。与其他已发布来源、CE 原始事件或未结束日期的冲突仍拒绝。
- 在同一 DuckDB 事务中发布数据并记录优先区间。概览、排行、目标和启用历史导入的
  Stats V1/V2 查询跳过区间内的原生事件汇总，避免同一天被加两遍。
- 原始事件、会话和顺序信息不删除；漏斗、路径及原始明细继续查询这些记录。
  这些结果只反映实际采集到的序列，无法补出 GA4 缺失的用户路径。
- 关闭历史数据显示时仍可查看原生汇总。GA4 不支持的跨维度、属性或小时查询继续
  显示排除原因，不用部分原生样本冒充完整 GA4 数据。
- 撤销导入会同时撤销优先区间，恢复原生汇总。降级到 v0.1.8 之前，必须先撤销
  采用此策略的导入，否则旧查询代码会把两份数据相加。

2026-10-16 的业务迁移以站点时区 Asia/Shanghai 的 10 月 14 日零点分界：
此前来源是冻结的 Plausible CE/既有历史包，之后已结束日期来源是 GA4。
真实 Google 数据从旧实例已有授权导出、校验后进入正常暂存和发布链路；这不代表
新实例的 Google 浏览器授权流程已完成端到端验收。

## 官方接口参考

- [Google 服务端 OAuth](https://developers.google.com/identity/protocols/oauth2/web-server)
- [账户与资源列表](https://developers.google.com/analytics/devguides/config/admin/v1/rest/v1beta/accountSummaries/list)
- [Data API runReport](https://developers.google.com/analytics/devguides/reporting/data/v1/rest/v1beta/properties/runReport)
- [字段兼容性](https://developers.google.com/analytics/devguides/reporting/data/v1/rest/v1beta/properties/checkCompatibility)
- [报告质量元数据](https://developers.google.com/analytics/devguides/reporting/data/v1/rest/v1beta/ResponseMetaData)
