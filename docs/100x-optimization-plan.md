# Evumi 全栈性能优化与用户体验升级方案（路线图）

> 本方案基于对 Evumi 核心服务、存储、查询、前端渲染与构建链路（`apps/*`、`packages/*`）的静态代码审查与定向剖析整理而成。所有设计均严格遵守 [AGENTS.md](../AGENTS.md) 架构不变量（单写者 `apps/analytics` 单 DuckDB 实例、隐私零原始 IP/UA 落库）及 [evumi-design-system](../.agents/skills/evumi-design-system/SKILL.md) 设计规范（Plausible 视觉基线、无边框无阴影平面卡片、无侧栏、**前端按卡片独立接口与失败隔离**）。
>
> **关于预估指标的说明**：下文中除明确标明为代码结构事实或构建产物实测体积（如 `world.json` 原始大小、脚本/打包字节数）的内容外，所有延迟、吞吐与倍率数字均为**基于瓶颈分析的工程假设与压测目标（Hypotheses / Targets）**，**并非已完成端到端压测的实测结果**，且不同调用路径的独立优化收益不可直接相乘；实际增益需按第四节之后的验收门禁在目标数据集上实测验证。

---

## 一、全局诊断：各调用路径的核心瓶颈与优化假设

Evumi 已经具备良好的工程底座（如内联时区偏移 `localTimestampSQL`、去掉主表 ART 索引、向量化 `DuckDBAppender`、`rollup.session_facts`、Zstd Parquet 冷热分层、只读连接池与前端取消信号）。但代码审查发现，**多条关键路径各自存在明显的退化悬崖或高开销瓶颈**——在大数据量（千万级事件）、多租户、持续写入、收入站点、高并发分享与移动弱网场景下容易放大延迟。

下面按彼此独立的场景路径分别列出**代码现状**与**优化目标假设（待端到端压测验证）**：

| 核心场景路径 | 代码审查发现的现状（事实） | 目标假设（Hypothesis，待压测验证） | 假设改善幅度 | 关键杠杆 |
| :--- | :--- | :--- | :---: | :--- |
| **冷启动仪表盘（30d / 12m）** | 路由无 SSR Loader 需多轮串行 RTT；无 HTTP 压缩；部分路径回退原表扫描 | SSR 脱水首屏 + Brotli + 预聚合小时/日立方体 + 范围失效缓存（目标 60–150ms） | 目标量级假设 | SSR Loader + Cube Rollup + 压缩 |
| **复访 / 团队并发 / 公开分享页** | 无服务端报表缓存与单飞合并，并发访问同一分享页会重复触发 DuckDB 查询 | 服务端 Singleflight + 分级 TTL/SWR + 预压缩直出 + ETag 304（目标命中 <5–15ms） | 取决于并发重复度与缓存命中率 | Server Report Cache + Singleflight |
| **切换日期 / 筛选 / 标签交互** | 切日期/筛选时部分视图回退骨架屏或强制 `key` 卸载重建，搜索未防抖 | 严格隔离租户/范围语义的同时减少不必要重挂 + 防抖 + 意图预取 | 消除不必要重建与重复查询 | 状态保持 + 防抖 + 预取 |
| **Rollup 激活后的写入吞吐** | 每批 ingest 在无索引 `session_facts` 上执行 4 次无时间边界扫描（随历史线性退化） | 补齐 `last_at`/`hour_ts` 分区剪枝 + 顺序批次直写 Appender（O(历史) → O(批次)） | 随历史行数增长显著放大（假设） | `syncSessionRollupInTx` 剪枝与直写 |
| **Stats API / Funnels / 会话时间线** | 部分路径绕过冷层剪枝、每行解析大 JSON、相关子查询或 JS 拉取大量行 | 全路径冷层剪枝 + Rollup 路由 + DuckDB SQL 下推 + `received_at` 边界 | 随冷层天数与事件量放大（假设） | 冷层剪枝 + SQL 下推 + 去重扫描 |
| **`/api/event` 采集延迟与多租户上限** | 生产端 `flushMs=100ms` 且 `maxLanes=32`（33 团队并发即 503）；`WATCH/MULTI` 冲突；默认全量 `console.log` | 单 Lua `EVALSHA` + 单连接复用 + 2–5ms 微批 + 可选仅记错误/丢弃诊断（目标消除 33 团队悬崖） | 延迟与多租户容量假设 | 原子 Lua 入队 + 无锁多路复用 |
| **托管追踪脚本传输体积** | 托管脚本未启用 HTTP 压缩与 ETag；内置插件未按需拆分 | 预压缩 Brotli/Gzip + 变体 ETag/304；后续按属性懒加载插件 | 静态体积可实测验证 | 预压缩 + 按需懒加载 |
| **历史数据导入（CSV/GA4/CE/Umami）** | 小批量事务、JS CRC32、GA4 按天串行请求、Umami 频繁 `Bun.gc(true)` | Appender 大批量 + 原生 CRC32 + GA4 多天合并 + 并发 S3 Spool | 批处理吞吐假设 | 批量 Appender + 多天合并 + 并发 |
| **前端包体与 Docker 镜像** | 源码包含大量 Shiki 语法包、`world.json` 被 Realtime 页引入、`.dockerignore` 未排除大目录与测试 | 裁剪语法包 + 懒加载 Ask/Settings + 3.3KB 质心 + 分语言包 + 完善 `.dockerignore` | 构建产物字节数可实测验证 | Tree-shaking + 压缩 + 忽略规则 |

### 全链路请求对比示意（首屏冷加载，时间为目标假设）

```mermaid
sequenceDiagram
    autonumber
    participant B as "Browser"
    participant S as "apps/server (Elysia + SSR)"
    participant DB as "SQLite / Redis Cache"
    participant A as "apps/analytics (DuckDB)"

    Note over B,A: "优化前：多轮串行 RTT + 重复 SQLite 查询 + 无压缩 + 写后全队缓存失效"
    B->>S: "GET /:domain (SSR)"
    S-->>B: "未压缩 HTML (仅骨架屏) + 未压缩 JS + world.json"
    B->>S: "RTT 1: GET /api/auth/get-session"
    S->>DB: "SQLite 会话查询"
    B->>S: "RTT 2: GET /api/site-access + /workspace + /org/list"
    S->>DB: "多次 SQLite 同步查询"
    B->>S: "RTT 3: 各独立卡片 + /ask 并行请求"
    S->>DB: "每卡重复鉴权/站点元数据查询"
    S->>A: "各卡片独立 HTTP IPC（overview 串行门与读池竞争）"
    A-->>S: "Ingest 提交清空全队缓存 -> 重复 totals 扫描"
    S-->>B: "未压缩 JSON"

    Note over B,A: "路线图全部落地后的目标形态（延迟为工程假设，需压测验证）"
    B->>S: "GET /:domain (SSR Loader + Brotli)"
    S->>DB: "无状态 CookieCache 验签 + 内存 LRU 读取 site/prefs"
    S->>A: "SSR 预取 overview (命中 Server 缓存或预聚合立方体)"
    S-->>B: "流式压缩 HTML (含首屏脱水数据) + 瘦身预压缩 JS"
    B->>S: "独立卡片请求（保留失败隔离）"
    S->>DB: "Singleflight 命中缓存或并发读池查预聚合立方体"
    S-->>B: "压缩响应 / 变体 ETag 304"
```

---

## 二、分析引擎与 DuckDB 存储层（查询与写入优化假设）

### P0-1. `syncSessionRollupInTx` 每次写入触发 4 次全历史表扫描（线性崩塌缺陷）
- **源码定位**：[`packages/analytics/src/rollup.ts`](../packages/analytics/src/rollup.ts#L470-L554)、[`packages/analytics/src/index.ts`](../packages/analytics/src/index.ts#L1322-L1339)
- **问题核验**：
  - 一旦团队激活 `rollup.session_facts`，每一次 `ingestMany` 事务都会调用 `syncSessionRollupInTx()`。
  - `rollup.ts:470-471` 在无主键、无 ART 索引的 `rollup.session_facts` 和 `rollup.session_hour_splits` 上执行无时间边界的 `DELETE WHERE id IN (...)`，紧接着重扫 `events` 做 32 个聚合，随后 `rollup.ts:535-536` 再次无时间范围全扫 `rollup.session_facts WHERE id IN (...)`。
  - 对比 [`ingest-batch.ts`](../packages/analytics/src/ingest-batch.ts#L1324) 已显式为 `main.sessions` 加上 `WHERE last_at>=? AND last_at<=?`，`rollup.ts` 遗漏了同样约束，导致 DuckDB 无法使用 RowGroup Zone Map 剪枝。
- **优化方案**：
  1. **Wave 1（假设显著降低历史表扫描开销）**：在 `RollupIngestDelta` 中记录待更新会话的 `minOriginalLastAt` / `maxOriginalLastAt` / `minOriginalFirstEvAt` 与 `existingRemoveIds`，为所有 `DELETE`、`flags SELECT` 与 `JOIN` 补全紧致时间窗口谓词；对全新创建的会话完全跳过 `DELETE`。
  2. **Wave 3（目标：顺序到达批次避免 SQL 重扫）**：`ingest-batch.ts` 已在内存中持有完整新会话与归因，正常顺序批次直接通过 `DuckDBAppender` 增量写入 `rollup`，仅乱序/合并/延迟 Webhook 回退 SQL `ev_agg`。

### P0-2. 缺少小时/日/页面级预聚合立方体，且现有 `session_facts` 存在“静默投毒失活”开关
- **源码定位**：[`packages/analytics/src/rollup.ts`](../packages/analytics/src/rollup.ts#L38-L57)、[`rollup.ts:109-125`](../packages/analytics/src/rollup.ts#L109-L125)、[`rollup.ts:251-361`](../packages/analytics/src/rollup.ts#L251-L361)、[`packages/analytics/src/index.ts`](../packages/analytics/src/index.ts#L336-L352)、[`packages/analytics/src/history-reports.ts`](../packages/analytics/src/history-reports.ts#L229-L376)
- **问题核验**：
  1. `session_facts` 仍是“每会话 1 行”（1,000 万事件 ≈ 330 万行），30d/12m/All 报表每次仍需扫描数百万行并对 VARCHAR `visitor_id` 执行 `COUNT(DISTINCT)` 哈希。
  2. `hasSessionless`、`hasMixedAttr`、`hasNonNative` 是**团队级永久粘滞布尔值**，任意 1 条无会话 Webhook 即可永久废掉全团队所有站点的 Rollup。
  3. 只要站点记录过 1 条收入事件，`hasRevenue` 即禁用 `canUseSessionRollup()` 及 `coalesceBreakdowns`，全站回退原表扫描。
  4. 仅 `overviewCard`/`overviewTotals` 调用 `ensureRollupFor()`；`overview`/`breakdown`/`statsQuery`/`statsV1`/`teamRollup` 从未触发。
  5. 缺少 `page`/`hostname`/`event`/`prop:*` 立方体，页面报表每次 2–3 遍原始事件扫描；日/月图无谓关联 `session_hour_splits`。
- **优化方案（目标假设：大时间窗查询大幅降低扫描行数）**：
  - 引入三级增量物化立方体：`rollup.hourly_dim_stats`、`rollup.hourly_page_stats`、`rollup.daily_visitors (site_id, day_utc, visitor_hash UBIGINT)`（无 Cookie 站点按 UTC 日轮换可直接 O(天数) `SUM(daily_uv)` 精确去重）。
  - 将毒丸标志细化为按站点的 `rollup.site_meta`，并用轻量侧表 `rollup.revenue_events` / `rollup.sessionless_events` 按需联查，收入与 Webhook 不再降级。
  - 补全所有入口的后台异步 `ensureRollupFor` 触发，绝不阻塞交互式读请求。

### P0-3. 每次写入清空全队缓存 + Hero 接口独占串行门 + 跨团队全局写锁
- **源码定位**：[`packages/analytics/src/index.ts`](../packages/analytics/src/index.ts#L276-L278)、[`index.ts:591-718`](../packages/analytics/src/index.ts#L591-L718)、[`index.ts:1463-1555`](../packages/analytics/src/index.ts#L1463-L1555)
- **问题核验**：
  1. `index.ts:694-712` 在每次 `ingestMany` 提交后删除整个 `${team}:` 前缀下的全部 `totalsCache` 与 `coalescedBreakdowns`，哪怕写入的是“当前秒”且缓存的是“历史 28 天”或其他站点。高频写入下同页 8 张卡片被迫重复执行 7–8 次 `totals()` 全表扫描。
  2. `overviewCard`/`overviewTotals`/`currentVisitors`/`details`/`sessionTimeline`/`teamRollup` 全部走独占 `this.serial`，且 `hasHigherPriorityPending()` 会排空整个读池，导致核心卡片完全串行。
  3. Team A 写入会全局互斥阻塞 Team B/C/D 的所有查询。
- **优化方案（目标假设：提升并发查询吞吐与缓存命中率）**：
  - **Wave 1**：`totalsCache` 与 `coalescedBreakdowns` 改为按 `(siteId, [minDirtyTs, maxDirtyTs])` 精准范围失效，历史闭区间在持续采集中保持常热。
  - **Wave 2**：将 `ensureRollupFor` DDL 彻底移至后台任务，把只读 Hero 接口全部迁入 `readConcurrent` MVCC 读池（默认可扩至 `Math.min(8, threads)`），全局锁仅保留给 `ATTACH`/`DETACH`/`CHECKPOINT`/DDL。

### P0-4. 8 个核心接口绕过冷层 Parquet 剪枝 + 会话单侧剪枝 + `ATTACH` Footer 风暴
- **源码定位**：[`packages/analytics/src/index.ts`](../packages/analytics/src/index.ts#L1442-L2093)、[`packages/analytics/src/cold-tier.ts`](../packages/analytics/src/cold-tier.ts#L375-L835)
- **问题核验**：
  - `statsQuery` 与 `statsV1` 调用 `readScope(db)` 未传 `range.start`，连“今天”的查询都会打开全部冷 Parquet 文件。
  - `retention`、`webVitals`、`webVitalsBreakdown`、`errors`、`errorIssue`、`details`、`sessionTimeline` 及全部导出接口均未调用 `buildPrunedTableSources`。
  - `cold_partitions` 缺少 `min_started_at`（无法剪枝更新的冷会话文件）与 `cols_json`（每次 `ATTACH` 触发全量 `parquet_schema` Footer 扫描）；`archiveColdDays` 上传 S3 后又立刻 `read_parquet` 全量回读。
- **优化方案（目标假设：大幅缩减冷层打开与 `ATTACH` 元数据开销）**：全路径接入 `buildPrunedTableSources`；在 `cold_partitions` 持久化 `min_started_at` 与 `cols_json`；`archiveColdDays` 改用临时表单遍聚合 + 写出，彻底消除 S3 回读。

### P0-5. `StatsQueryEngine` 多重冗余扫描、每行 7KB JSON 解析与相关子查询
- **源码定位**：[`packages/analytics/src/stats-query.ts`](../packages/analytics/src/stats-query.ts#L47-L386)
- **问题核验**：未走 Rollup 与冷层剪枝；`eligible` `SELECT *` 未物化；任意 `visit:*` 触发 `session_meta` 全量重扫 `arg_min`；无会话指标仍跑 `session_values`；无扇出仍跑 `COUNT(DISTINCT id)`；`visit:country_name` 每行解析 7KB JSON 字典；`group_conversion_rate` 用相关子查询。
- **优化方案（目标假设：减少 `StatsQueryEngine` 重复扫描与每行开销）**：路由至 Rollup + 冷层剪枝；标准 `visit:*` 直接读 `sessions`/`session_facts`；按需省略 `session_values`；无扇出用 `COUNT(*)`；国家名称聚合成结果后在 JS 中 O(1) 翻译；相关子查询改为单次 `LEFT JOIN` CTE。

### P0-6. `ActiveSessionCache` 超 5 万会话失活死亡螺旋 + `maxAttached=4` 缓存雪崩
- **源码定位**：[`packages/analytics/src/ingest-cache.ts`](../packages/analytics/src/ingest-cache.ts#L297-L560)、[`packages/analytics/src/ingest-batch.ts`](../packages/analytics/src/ingest-batch.ts#L721-L746)、[`apps/analytics/src/runtime.ts`](../apps/analytics/src/runtime.ts#L75)
- **问题核验**：LRU 淘汰 1 条活跃会话即抬高全局 `uncoveredMaxLastAt`，导致 `coversWindow()` 在随后 28 分钟持续失效、每批写入回查 DuckDB；`getCandidates` 执行 `sites × visitors` 笛卡尔积；超过 4 个活跃团队时 `DETACH` 清空全部内存缓存。
- **优化方案（目标假设：消除高活跃度下的缓存抖动与重复回查）**：`getCandidates` 直接接收批内唯一 `(siteId, visitorId)` 对；引入 30 分钟分片 Bloom 过滤器替代全局 `uncoveredMaxLastAt`；将内存缓存与 DuckDB `DETACH` 解耦并调高大内存主机 `DUCKDB_MAX_ATTACHED`。

### P1 分析层高收益项汇总
- **写入期持久化 `acquisition_channel`**（[`ingest-batch.ts:304`](../packages/analytics/src/ingest-batch.ts#L304)）：写入期 O(1) JS `Set` 计算落库，消灭每行 117 域名 `CASE WHEN`。
- **`sessionTimeline` 补齐 `received_at` 边界**（[`index.ts:1615`](../packages/analytics/src/index.ts#L1615)）：按 `sessions.started_at`/`last_at` 剪枝。
- **`details(sessions)` 先分页再回填**（[`index.ts:1561-1575`](../packages/analytics/src/index.ts#L1561-L1575)）：跳过空搜索 `contains`、先 `LIMIT 25` 再补齐 25 条会话。
- **`Funnels` / `Explore` 下推至 DuckDB SQL**（[`funnels.ts`](../packages/analytics/src/funnels.ts#L136-L491)）：用 DuckDB 窗口函数替代 JS 拉取 10 万行，目标突破 10 万事件 422 限制。
- **清理 `bots.ts` 4 个常驻 ART 索引与多重扫描**（[`bots.ts`](../packages/analytics/src/bots.ts#L17-L184)）、合并 `web-vitals` breakdown 三重 `json_extract_string` 为单次 `json_transform`（[`web-vitals.ts:147`](../packages/analytics/src/web-vitals.ts#L147)）、缓存 `HistoryReports.files()` 消除无导入团队每请求的元数据查询、流式直出 CSV/NDJSON 导出替代百兆 JSON 字符串包装。

---

## 三、后端服务、SQLite 控制面与 Redis/BullMQ 采集链路（吞吐与并发优化假设）

### P0-7. 采集队列的“33 团队 503 悬崖”、100ms 延迟地板与 `WATCH/MULTI` 碰撞
- **源码定位**：[`packages/queue/src/teams.ts`](../packages/queue/src/teams.ts#L74-L171)、[`packages/queue/src/index.ts`](../packages/queue/src/index.ts#L273-L340)、[`packages/queue/src/order.ts`](../packages/queue/src/order.ts#L55-L195)、[`apps/server/src/services/ingest.ts`](../apps/server/src/services/ingest.ts#L91-L224)
- **问题核验**：每队独占 TCP 连接且上限 `maxLanes=32`，等待 `flushMs=100ms` 期间持续占位——33 个团队在 100ms 内各发 1 条事件即触发 `HTTP 503 Event producer is busy`；`WATCH/MULTI` 与消费端 `commitHeadsLua` 频繁冲突重试最多 12 轮。
- **优化方案（目标假设：消除 33 团队悬崖并大幅降低入队延迟）**：合并为单条原子 Lua 脚本 `evumiAppendBatchV1`（`EVALSHA`，1 RTT 零冲突）+ 全部团队复用 1 条共享 Pipeline `IORedis` 连接 + 生产端默认 `INGEST_FLUSH_MS` 降至 2–5ms（依赖消费端 16k 批量合并）。

### P0-8. 全站零 HTTP 响应压缩（`zstd`/`br`/`gzip`）与静态/脚本零 `ETag`
- **源码定位**：[`apps/server/src/server.ts`](../apps/server/src/server.ts#L14-L31)、[`apps/server/src/module/web.ts`](../apps/server/src/module/web.ts#L12-L44)、[`apps/server/src/module/assets.ts`](../apps/server/src/module/assets.ts#L53-L102)
- **问题核验**：全站无任何 `Content-Encoding` 压缩，前端入口 JS、世界地图、SSR HTML、JSON 报表与追踪脚本全部裸传；`web.ts` 每次请求（含 SSR）都做磁盘 `exists()` 系统调用且无 `ETag`/`304`。
- **优化方案（静态与文本响应可显著降低传输字节数）**：在 `apps/server` 增加统一压缩中间件（`zstd` > `br` > `gzip`，保留流式 SSR、跳过 SSE / Range / `no-transform` 与二进制压缩格式）；`assets.ts` 预缓存 `{ raw, br, gz, etag }`；`web.ts` 启动时建静态文件内存索引并支持预压缩 `.br`/`.gz` + 变体 `ETag`/`304` + 0 次 SSR `stat()`。

### P0-9. 服务端缺少报表缓存、单飞合并（Singleflight）、SWR 与零拷贝直出
- **源码定位**：[`apps/server/src/services/reports.ts`](../apps/server/src/services/reports.ts#L47-L269)、[`apps/server/src/services/analytics.ts`](../apps/server/src/services/analytics.ts#L31-L125)、[`apps/server/src/services/share-links.ts`](../apps/server/src/services/share-links.ts#L390-L577)
- **问题核验**：公开分享页/Explore 遭遇并发访问会向 DuckDB 轰炸数千次完全重复的查询；私有卡片在 `apps/server` 侧做无意义的 `response.json()` + Elysia 再次 `JSON.stringify`。
- **优化方案（保留前端按卡片独立边界；目标假设：高并发分享与复访场景显著降低 DuckDB 负载）**：建立受字节预算约束的 **Report Cache + Singleflight 合并器**（`current-visitors` 5s 合并、实时范围 10–15s Fresh + 30s SWR、历史闭区间 5–15 分钟 + 强 ETag/304 + `siteEpoch` 失效），并对未改写的私有报表实现预压缩字节流零拷贝直出。

### P0-10. Better Auth 无 Cookie 缓存 + 每次 API 读取伴随同步写盘
- **源码定位**：[`packages/auth/src/server.ts`](../packages/auth/src/server.ts#L99-L185)、[`apps/server/src/plugins/auth.ts`](../apps/server/src/plugins/auth.ts#L5-L22)、[`packages/db/src/index.ts`](../packages/db/src/index.ts#L300)、[`packages/db/src/api-keys.ts`](../packages/db/src/api-keys.ts#L53-L75)
- **问题核验**：单页多张并行卡片会触发数十次同步 SQLite 查询；SQLite `cache_size` 仅 4MB、`mmap_size=0`；`authenticateApiKey` 每次只读 Stats API 都执行写库（在保持 SQLite 默认持久性下每次写入都会落盘同步）。
- **优化方案**：保留 SQLite 默认持久性（不降低 `PRAGMA synchronous`），通过扩大页缓存与内存映射（`cache_size=-32000` / `mmap_size=134217728`）、补齐缺失复合/部分索引、防抖 `api_keys.last_used_at`（60s）、将非持久化限流计数迁出同步写盘，以及启用可控会话与控制面读缓存（变更即时失效）来消除冗余读写。

### P0-11. 采集热路径默认每事件同步 `console.log` + 单子进程串行 UA 分类瓶颈
- **源码定位**：[`apps/server/src/module/ingest.ts`](../apps/server/src/module/ingest.ts#L13-L25)、[`apps/server/src/services/ua-classifier.ts`](../apps/server/src/services/ua-classifier.ts#L46-L189)、[`apps/server/src/services/bot-rules.ts`](../apps/server/src/services/bot-rules.ts#L15-L75)
- **问题核验**：高流量部署下每事件 `console.log` 带来同步 stdout 开销；UA LRU 仅 5,000 条且每次命中跑 OpenSSL `SHA-256`；未命中经单个串行子进程排单队且线性扫描 629 条正则 + 对人类无条件跑 `isbot()`。
- **优化方案（目标假设：提高峰值采集吞吐与尾延迟稳定性）**：容器部署默认 `INTAKE_DIAGNOSTICS=errors` 仅记录错误/丢弃诊断（保留 `true`/`false`/未设置兼容行为）；UA LRU 改用加盐 128 位 `Bun.hash`、扩容至 32k、加并发未命中 Singleflight 合并与零克隆冻结结果；后续用 RE2 或多子进程池 + 分块二分正则替代单串行 IPC。

### P1 后端与队列高收益项汇总
- **终结队列 100ms 空转风暴**（[`teams.ts:471-592`](../packages/queue/src/teams.ts#L471-L592)）：基于 `{prefix}:active-queues` 的事件驱动调度 + Pub/Sub 唤醒 + `EVALSHA` + `SCARD` O(1) 检查（目标显著降低空载 Redis 命令数）。
- **延迟 GeoIP + Salted LRU + `Uint32Array` 扁平 CIDR 表**（[`geoip.ts`](../apps/server/src/services/geoip.ts#L16-L82)、[`traffic-filter.ts`](../apps/server/src/services/traffic-filter.ts#L23-L98)）：16k 加盐 IP LRU + 扁平 `Uint32Array` 消除 67k `BigInt` 二分与 GC。
- **消除 SQLite 缺失索引与 N+1**（[`packages/db/src/index.ts`](../packages/db/src/index.ts#L114-L442)、[`notifications.ts`](../packages/db/src/notifications.ts#L32-L67)）：为 `outbox`/`ce_import_runs`/`notification_runs`/`site_domains`/`sites`/`funnels` 补齐索引；合并 `publicSites()`、`/api/me`（带 `organization.logo`）、`/api/workspace`。
- **通知引擎与 AI Ask 提速**：通知调度用 O(1) 时区偏移替代 1,440 步 `Intl` 循环；`AnalyticsQueryService.compare()` 在一个单站点并发配额内依次查询两个时段（不并行，避免实际并发超过配额），并在配额内并行化多站通知构建；预编译 Ask 14 个 Zod JSON Schema、1 次 SQLite 预检、`content_block_stop` 提前并行派发工具；ZIP 导出改用 `Bun.hash.crc32` + 异步压缩；`public-reports.ts` 预编译脱敏正则。

---

## 四、Web 前端、SSR、包体瘦身与渲染性能（首屏与交互流畅度优化假设）

### P0-12. 零 SSR 数据加载与 3–5 轮串行冷启动鉴权瀑布
- **源码定位**：[`apps/web/src/router.tsx`](../apps/web/src/router.tsx#L7-L30)、[`apps/web/src/features/site-screen.tsx`](../apps/web/src/features/site-screen.tsx#L177-L194)、[`apps/web/src/components/app-frame.tsx`](../apps/web/src/components/app-frame.tsx#L27-L42)、[`apps/web/src/routes/$teamSlug.sites.tsx`](../apps/web/src/routes/$teamSlug.sites.tsx#L22-L28)
- **问题核验**：0 个 route `loader`，冷启动 `/$domain` 依次串行等待 SSR 骨架 → `get-session` → `site-access` + `workspace` + `organization/list` → 9 张报表；`$teamSlug.*` 路由在 `directTeam` 已存在时仍无条件发 `by-slug`。
- **优化方案**：`db.teams()` 补全 `organization.logo` 合并 3 个初始化接口；引入 TanStack Start SSR Loader + `@tanstack/react-router-ssr-query` 预取会话、`site-access` 与首屏 `overview`；`$teamSlug.*` 路由加 `enabled: !directTeam`。

### P0-13. 每次切日期/筛选/标签全页闪回空白骨架屏 + 页面强制销毁重挂
- **源码定位**：[`apps/web/src/lib/report-query.ts`](../apps/web/src/lib/report-query.ts#L43-L59)、[`apps/web/src/features/site-screen.tsx`](../apps/web/src/features/site-screen.tsx#L669-L715)、[`apps/web/src/lib/use-report-tab.ts`](../apps/web/src/lib/use-report-tab.ts#L4-L19)
- **问题核验**：`reportQueryOptions` 把日期/筛选放进 `identity`，导致每次切换全页闪退为 `<Skeleton>`；`DetailPage`/`BotPage` 用日期/筛选拼 React `key` 强行销毁重建；`useReportTab` 首次渲染发完默认标签查询又被 `useEffect` 取消。
- **优化方案**：在严格按 `(report, teamId, siteId, publicAccessKey)` 隔离租户与公开策略的前提下保留同卡上一份数据（平滑 `opacity-60` + `aria-busy`）；剔除 `DetailPage`/`BotPage` 动态重挂 `key`；客户端同步读取 `useReportTab` 初始值。

### P0-14. 客户端包体膨胀（515 个 Shiki 语法包、双语全量打包、232KB `world.json` 与急切 Markdown）
- **源码定位**：[`apps/web/vite.config.ts`](../apps/web/vite.config.ts#L1-L43)、[`packages/ui/src/components/globe-map.tsx`](../packages/ui/src/components/globe-map.tsx#L6-L33)、[`apps/web/src/features/settings/site-settings.tsx`](../apps/web/src/features/settings/site-settings.tsx#L1-L14)、[`apps/web/src/features/account/team-settings.tsx`](../apps/web/src/features/account/team-settings.tsx#L26-L30)
- **优化方案**：裁剪 `@pierre/highlights` 仅打包 JS/TS/JSX/TSX/JSON/HTML/CSS/text（砍掉 >450 个冷门语法 chunk / ~10MB+）；`GlobeMap` 改用 3KB 预计算 `country-centroids.json` 替代 232KB `world.json`；`WorldMap` 换 110m TopoJSON + `preloadableLazy`；懒加载 `AskPanel`/`AskMarkdown` 与全部设置子分区；开启 Paraglide 按语言拆包。

### P0-15. 高频重渲染瀑布、60–120Hz 地图悬停卡顿与数百次未缓存 `Intl` 实例化
- **源码定位**：[`packages/ui/src/components/globe-map.tsx`](../packages/ui/src/components/globe-map.tsx#L194-L239)、[`packages/ui/src/components/world-map.tsx`](../packages/ui/src/components/world-map.tsx#L26-L124)、[`packages/ui/src/index.tsx`](../packages/ui/src/index.tsx#L294-L303)、[`packages/ui/src/lib/number-format.ts`](../packages/ui/src/lib/number-format.ts#L2-L11)
- **优化方案**：`GlobeMap` 用 `useRef` 持数据（不再每 10s 重建 canvas/observers 与强制回流）、悬停提示改 DOM ref 直接定位（0 React 重渲染）；`WorldMap` 隔离静态 memoized 路径层与悬停提示；模块级缓存全部 `Intl.NumberFormat` / `Intl.DisplayNames` / `Intl.DateTimeFormat`；`ReportPanel` 包裹 `React.memo` 稳定 props；同步升级 `@evumi/analytics-react`。

---

## 五、用户体验（UX）专项升级方案

1. **终结搜索风暴与返回键污染**：[site-directory.tsx](../apps/web/src/features/sites/site-directory.tsx#L38-L52) 按单站保留摘要缓存（搜索 0 请求、0 闪烁）；全站服务端搜索统一 200ms 防抖 + `AbortSignal`；通知页搜索改 `history: "replace"`；仅在弹窗打开时加载频道列表。
2. **克制精准的意图预取**：严格遵循“未选中标签不自动预取整组数据”，仅在鼠标悬停/聚焦（80ms 意图防抖）站点卡片、日期预设或报表导航项时预取对应数据与 chunk。
3. **图表与筛选器交互升级**：趋势图结构化对比 Tooltip（含日期头、色点、同期对比 `%` 涨跌）与拖拽框选放大（Brush-to-Zoom）；可搜索时区选择器（420 项）与顶部站点切换器；筛选国家列表显示本地化名称；补齐 `⌘K` 快捷跳转面板（复用共享 Dialog）。
4. **消除死胡同、闪烁与 320px/390px 触达瑕疵**：补齐 10+ 处缺失的 `<ErrorState>` 重试按钮；修复嵌入 `/share/*?theme=` 首屏闪烁与登录页表单跳动；修复窄屏对比状态隐藏、地图缩放 44px 触达与触屏首次轻点预览提示、以及 `GoalReportRows` 触达高度覆盖。

---

## 六、Tracker、SDK、导入引擎、多节点协调与镜像打包优化

- **Tracker 与托管脚本**：托管入口按 `data-web-vitals`/`data-js-errors` 懒加载独立插件 + Brotli 预压缩（目标显著缩减默认加载体积，待实测）；优化 [`reliable-transport.ts`](../packages/tracker-assets/src/reliable-transport.ts#L30-L154) 缓存单次 JSON 序列化与按需落盘（无过期项时跳过冗余 `storage.setItem`）；`/api/event` 支持有界批量数组合并卸载时 Web Vitals；拆分 `@evumi/tracker` 可选模块恢复 Tree-shaking；修复 `error-report.ts` 超限后仍解析 50 帧堆栈的问题。
- **多节点协调与 Docker**：[`handoff.ts`](../packages/shared/src/handoff.ts#L271-L380) 内存缓存取代每请求 3 次 `readFileSync`；[`lease.ts`](../packages/shared/src/lease.ts#L165-L322) 切换单调时钟 `performance.now()` + Singleflight + Redis Pub/Sub 毫秒级切主；修复 [`restart-owner.ts`](../packages/shared/src/restart-owner.ts#L10) 与 `compose.yml` `init: true` 冲突；`.dockerignore` 排除 `promo/` 与测试/文档目录；优化 `retainAssets()` 跳过已存在哈希文件与 `.br`/`.gz` sidecar，并移除 `EVUMI_OWNERSHIP=redis` 无用 `/tmp` 拷贝。
- **导入引擎（目标假设：大文件/GA4 导入大幅提速）**：DuckDB 暂存升级 `DuckDBAppender` 16k 批量 + `zlib.crc32` + 实时进度条；GA4 从按天串行改为 30–90 天 × 10 万行批量；CE 导出改追加日志消除 O(P²) `manifest.json` 重写；Umami 移除每 4MB 冻结整个分析进程的 `Bun.gc(true)`；Remote S3 Spool 并发池 + 批量 `DeleteObjects`。

---

## 七、四阶段落地路线图与验收门禁（目标假设，需压测验收）

```mermaid
flowchart LR
    W1["Wave 1: 止血与立竿见影 (3–5 天)\n压缩 + SQLite/索引 + Rollup 剪枝 + 防抖与渲染优化\n假设目标: 显著改善首屏传输、写入剪枝与交互流畅度"]
    W2["Wave 2: 并发引擎与采集去悬崖 (1–2 周)\nReport Cache/Singleflight + 原子 Lua 队列 + SSR 脱水 + 读池解耦\n假设目标: 提升高并发读取吞吐 + 消除 33 团队 503 悬崖"]
    W3["Wave 3: 预聚合立方体与包体瘦身 (2 周)\n小时/日/页立方体 + 去毒丸 + 裁剪 Shiki/TopoJSON/分语言包 + 懒加载 Tracker\n假设目标: 大库长周期查询降阶 + 前端首屏包体瘦身"]
    W4["Wave 4: 深度查询下推与进阶 UX (1–2 周)\nStats/Funnel/Explore SQL 下推 + ⌘K/Brush 图表 + 导入批量化 + 协调层零盘 I/O\n假设目标: 打通剩余慢查询与导入瓶颈"]
    W1 --> W2 --> W3 --> W4
```

### 验收压测门禁（目标值，待按阶段实测确认）
1. **混合读写仪表盘**：1,000 万事件 + Rollup + 持续 1,000 EPS 写入下，10 张并发卡片 p95 **< 100ms**，Rollup 写入 p99 **< 30ms**。
2. **多租户采集悬崖**：100 团队并发低频发往 `/api/event`，0 次 503，p95 **< 15ms**。
3. **分享页高并发惊群**：200 并发请求同一公开分享页，DuckDB 实际执行次数 **≤ 1 轮卡片数**，p95 **< 20ms**。
4. **前端包体与交互**：默认 `/js/script.js` Brotli **< 4 KB**，Dashboard 首屏 JS Brotli **< 180 KB**，320px/390px 实测通过（卡片查询仍遵守租户/范围快照隔离规则）。
