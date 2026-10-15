# Evumi Analytics 首版架构与实施计划

评审稿 · 2026 年 10 月 14 日

**首版目标：替换现有 Plausible，迁入历史数据，继续使用原版 Plausible JS，并提供完整的可配置转化漏斗。** 首版必须交付 Plausible 数据迁移、Google OAuth 授权导入 GA4、日常分析与管理能力；下文各阶段都是同一个 V1 的内部里程碑，不把导入和漏斗放到后续版本。

工程以本地 meme 为基底，采用 Bun workspace、TypeScript、TanStack Start、Elysia、Better Auth 和 Drizzle。配置数据存 SQLite，分析数据按团队存 DuckDB，异步任务使用 BullMQ 与 Redis，使用 Docker 部署。UI 按已整理的 [Evumi UI skill](evumi-design-system/SKILL.md) 实施。

本稿保留首版实施方案；实际已实现功能、验证结果与缺口以 `docs/progress.md` 为准。文中容量和性能数字仍是待验证目标，不能视为生产验收结果。

## 1. 兼容基线与首版边界

用户当前实例按“最新版”处理。本次通过 GitHub Release API 核对，Plausible 最新稳定 CE 为 **v3.2.1**。代码协议以该 tag 固定；产品功能同时对照 2026-10-14 可见的官方文档，将新版漏斗、收入分析和路径探索纳入 V1。实施启动时记录源实例实际镜像 digest、数据库迁移版本、JS 文件与配置，防止 `latest` 标签变化造成口径漂移。[P1][P2]

“可替换”包含四层：追踪协议可接替、历史数据可迁入、报表和管理能力可接替、切换可验证且能回退。用户已明确改为完全对齐 https://plausible.io/plausible.io 在线演示页的界面和产品行为；CE 中没有的功能也在首版实现。meme 继续提供工程架构与基础 UI 组件。

### 首版功能对齐清单

以下是 Evumi 的交付要求，不代表这些功能全部在 CE 中提供。官方托管版的能力用来补齐分析需求；订阅收费、发票、托管平台运维和企业采购流程不属于本次自托管替代目标。

| 编号 | V1 必须交付 | 具体范围与验收方式 |
| --- | --- | --- |
| F01 | 原版 JS 与 Events API 兼容 | 旧式 script 标签与源实例当前 JS、`/api/event`、字段别名、text/plain JSON、CORS、SPA、hash 模式、手动 pageview、自定义事件、属性、非交互事件；用真实版本脚本回放 |
| F02 | 追踪扩展与安装检查 | 外链、下载、404、表单、收入、滚动和 engagement 数据；以实际 tracker 版本支持的功能建立用例；保留 opt-out 和代理部署能力 |
| F03 | 概览与实时 | 访客、访问、PV、跳出率、访问时长、页面参与、当前访客、趋势、时间粒度、时区和周期比较 |
| F04 | 维度报表 | 来源、渠道、Referrer、UTM、页面、入口/出口、国家/地区/城市、设备、浏览器/OS 及版本、hostname |
| F05 | Goals 与 Properties | 页面/事件目标、属性过滤目标、目标转化、属性值下钻；导入目标配置，不仅导入统计数字 |
| F06 | 筛选与保存 | 组合筛选、保存分群、图表注释、过滤后的 CSV 导出；所有报表使用一致作用域 |
| F07 | 三类转化漏斗 | 顺序、严格连续、可跳步；创建/编辑/复制/归档、属性条件、窗口、日期比较、来源拆分、耗时、收入与流失 |
| F08 | 路径探索 | 从页面/事件向前或向后探索，页面目录分组、无后续行为、筛选；按需展开，限制扫描量 |
| F09 | 收入分析 | 精确小数、币种、收入目标、来源与步骤归因；有已入库汇率时按固定汇率版本换算，不直接相加不同币种 |
| F10 | Plausible 导入 | 标准 ZIP/CSV 汇总导入，以及 CE 原始事件/会话与配置的迁移工具；保留已经导入 Plausible 的历史数据 |
| F11 | Google 授权导入 | Google OAuth → 选择 GA4 Property → 预览日期/冲突 → 后台导入 → 对账；支持刷新授权、限流退避、续传、重试和撤销导入 |
| F12 | Search Console | 单独授权、选择已验证资源、查询词/点击/展示/CTR/排名；显示数据延迟，点击数不混作本站访客数 |
| F13 | 团队与权限 | 多团队、多站点、Owner/Admin/Editor/Viewer、按站点 Guest；邀请、成员移除、所有权保护、站点转移 |
| F14 | 分享与汇总 | 公共仪表盘、私密分享链接及密码/固定分群、嵌入；团队站点汇总；每站点 UV 不冒充跨站去重人数 |
| F15 | 通知 | SMTP 邮件报表、流量异常通知、可配置 Slack 报表；均为可选启用功能，具备重试、去重和发送记录 |
| F16 | 查询和管理 API | Stats API v1、v2；Sites/Goals/Properties/共享链接等公开管理接口逐项列契约；支持 scoped API key、限流和导入数据选项 |
| F17 | 账户与设置 | 注册/邀请策略、登录、密码重设、2FA、会话管理、站点域名/时区、过滤规则、数据保留/删除/导出 |
| F18 | 运维可用性 | Docker/Compose、外接 Redis、外部挂载 SQLite、备份恢复、队列指标、查询超时、健康检查、升级迁移与回退说明 |

协议、过滤和指标基线分别来自官方接口与指标定义；高级分析功能按公开行为实现。[P3][P4][P5][P6][P7][P8] Google Workspace 等企业 SSO 不在已确认的自托管使用场景中，先记录为独立范围项；如源实例盘点发现正在使用，则必须在切换前补齐。任何已用功能都不能以“后续版本”静默跳过。

源实例私有前端 API 和数据库布局不作为长期公开兼容接口。外部脚本使用的公开 API 必须经过契约测试；密钥可以重新签发，权限不可扩大。

## 2. 总体架构

首版使用一份应用镜像、两个运行角色：`app` 承载 Web/API；`analytics` 独占 DuckDB 的读写访问并运行有界后台任务。已有 Redis 可直接接入；没有时由 Compose 启动独立 Redis。SQLite 是挂载文件，没有额外的 SQLite 服务容器。

```mermaid
flowchart TB
  JS[网站上的原版 Plausible JS] --> API[app / Elysia 事件入口]
  UI[浏览器 / Evumi 工作台] --> WEB[app / TanStack Start 与管理 API]
  API --> QUEUE[Redis / BullMQ]
  WEB --> CFG[SQLite / 用户 团队 站点 配置]
  WEB -->|内部鉴权查询| ENGINE[analytics / 单写入进程]
  WEB -->|导入 导出 报表任务| QUEUE
  QUEUE --> ENGINE
  ENGINE --> DB[按团队隔离的逻辑 DuckDB]
  DB --> LOCAL[默认：本地持久卷]
  DB -.可选存储后端.-> R2[R2 或 S3 / object storage 扩展]
  GOOGLE[Google API / GA4 与 Search Console] -->|授权读取| ENGINE
  LEGACY[Plausible 导出或只读迁移包] -->|流式读取| ENGINE
  ENGINE -->|任务状态与结果引用| WEB
```

默认一个 analytics 进程管理团队库，有全局内存和并发预算。前端/API 容器不打开 DuckDB 文件，也不直接查询对象存储。多个连接与线程只能在该持有进程内协调；首版不以扩容容器的方式增加 DuckDB 写入者。

SQLite 控制面由 app 管理，analytics 通过内部接口读取任务配置、回传状态，不复制账号数据库。分析任务的最终提交状态以 DuckDB 内的 manifest 为准，SQLite 只是控制面投影；重启后可对账恢复，避免两库事务不一致导致重复发布。

### 工程结构

```text
evumi/
  apps/
    web/                 TanStack Start 工作台
    server/              Elysia API、认证、控制面
    analytics/           DuckDB 所有者、查询、BullMQ workers
  packages/
    auth/                Better Auth 与团队权限适配
    db/                  Drizzle SQLite schema 与迁移
    analytics-core/      指标、会话、筛选 AST、查询编译
    analytics-storage/   local / object-storage 适配与数据库生命周期
    plausible-compat/    Events、Stats、Sites API 契约与 fixtures
    tracker-assets/      原版 JS 及版本、配置模板、许可证
    imports/             Plausible CSV、CE 迁移、GA4 adapters
    jobs/                BullMQ 队列、任务类型、幂等协议
    ui/                  精简 UI 与 TanStack Charts 公用组件
    data-table/          重做外观的 TanStack Table
    shared/              DTO、校验与通用类型
  deploy/                Dockerfile 与两套 Compose 示例
  .agents/skills/evumi-design-system/
```

保留 meme 的分层与工作区约定；替换 D1/Worker 绑定，不把整套博客业务迁入。Bun 使用与 `@duckdb/node-api` 的 native binding 兼容性在阶段 0 验证；若有阻碍，可只把 analytics 入口运行于 Node LTS，仍保持 TypeScript 与同一 workspace。

## 3. 团队隔离与存储

**一个团队对应一个逻辑 DuckDB 数据库。** 同团队多个站点在库内由 `site_id` 区分；用户可加入多个团队。用户身份不决定数据库文件，团队重命名、成员变化不改变存储标识。

2026-10-15 实现更新：每团队独立持久采集队列，可为新团队固定多个按站点分配的分区；有限 worker 轮转，共享唯一 DuckDB owner。批次去重、会话计算和批量 SQL 替代逐事件 SQL。现行文件布局、缓存配置、可选 S3/R2 适配及验收边界以 [DuckDB 存储](duckdb-storage.md) 为准。按站点独立数据库仍是未来迁移选项。

已知机器人另走低优先级、小容量的团队诊断队列，写入独立 `bot_events`，不进入人类访客/会话指标。站点「更多 → 机器人流量」提供日期、搜索和分页。诊断为尽力记录，保留最近 30 天查询；手动屏蔽和垃圾来源仍直接丢弃。正常流量的入队持久性要求不降低。

```mermaid
flowchart LR
  U[用户 / 可加入多个团队] --> TA[团队 A]
  U --> TB[团队 B]
  TA --> SA[站点 A1 与 A2]
  TB --> SB[站点 B1]
  SA --> DA[team A / analytics.duckdb]
  SB --> DB[team B / analytics.duckdb]
  META[SQLite / 成员权限与存储映射] -.校验.-> TA
  META -.校验.-> TB
  DA --> POOL[有界数据库生命周期管理]
  DB --> POOL
```

本地布局示意：`/data/config/app.sqlite`、`/data/teams/{team-id}/analytics.duckdb`、`/data/spill`、`/data/imports`。团队 id 使用服务端生成的稳定标识；请求中的站点必须经服务端映射到团队。为兼容按 domain 上报的 JS，同一实例中的追踪域名及别名须有唯一归属。

Owner 可管理团队及所有权，不能删除或降级最后一个 Owner；Admin 管理站点和成员但不能授予 Owner；Editor 管理获授权站点的分析配置；Viewer 只读；Guest 仅访问被授权站点。权限检查覆盖查询、缓存、导出、后台任务、分享链接和迁移入口。[P9]

### R2 的位置

文章介绍的 `duckdb_object_storage` 使用 SlateDB 提供虚拟文件系统；逻辑 DuckDB 文件及恢复所需 WAL 落对象存储，计算仍在 Docker 内执行。它不是把一个正在写的 `.duckdb` 文件简单上传到 R2，也不是部署到 Cloudflare Workers。[S1][S2]

逻辑 URI 不等于物理对象 key。`bucket/root` 是扩展初始化时的配置，SlateDB 管理下层对象布局；同一初始化实例不能按请求不断切换这些设置。首版可在同一存储域内使用团队独立逻辑文件；如要求每团队独立凭证、bucket 或物理生命周期边界，需要隔离运行上下文，并验证资源成本。删除团队必须走存储适配器，不能猜测 R2 前缀后批量删除。[S2]

R2 作为可选后端，需要验证认证、读写、崩溃恢复、并发写保护、备份恢复及内存。默认本地 DuckDB 即可完成 V1 替换；R2 未过这些检查时不标为可用于生产。扩展默认缓存约 512 MiB 数据加 128 MiB 元数据，独立于 DuckDB 的 memory_limit；小内存配置必须显式降低并测量。跨进程只读视图存在刷新延迟，实时查询默认使用写入者内部连接。[S2]

## 4. 实时事件入库流程

```mermaid
sequenceDiagram
  participant J as 原版 Plausible JS
  participant A as app 事件入口
  participant Q as Redis BullMQ
  participant W as analytics
  participant D as 团队 DuckDB
  J->>A: POST /api/event
  A->>A: 协议校验 / domain映射 / 过滤 / 匿名标识
  A->>Q: 有界微批入队，保留事件ID与接收顺序
  Q-->>A: 已接受任务
  A-->>J: 与协议一致的成功响应
  Q->>W: 批次任务，至少一次投递
  W->>D: 事务：事件 + 会话 + 批次幂等标记
  D-->>W: commit
  W-->>Q: 完成任务
  W->>W: 推进数据水位 / 更新查询缓存版本
```

微批同时限制条数、字节数和最长等待时间。只有队列接受后才返回成功；Redis 不可用或容量耗尽时给出可观测失败，不能把丢弃的事件当作已接收。BullMQ 的 jobId 不是最终去重依据；数据库的入库批次标记必须与数据同事务提交。[S3]

事件接收时分配内部 id、UTC 接收时间和稳定顺序键。没有发生时间的旧 JS 按服务端观察顺序处理；重试保留相同键。合法重复点击不能因为内容相同被去掉。IP 只在可信代理解析、排除规则和匿名标识生成时短暂使用，不写入队列或普通日志；UA 归类与地域库的版本在对齐验证中固定。

会话规则、每日访客标识、非交互事件、来源归因和跨日行为按基线测试。最近会话状态有持久化恢复路径；Redis 缓存丢失不能导致所有会话重新计数。统计查询按明确快照/水位读取，界面显示必要的数据延迟。

Redis 要配置持久化与 `noeviction`，队列结果和失败记录有界保留。若使用 AOF everysec，主机突然故障仍存在约一秒的持久化窗口；“已入队”不能被描述为任何故障下零丢失。更高持久性档位单独压测。[S3][S4]

## 5. 统一数据模型与查询

| 数据域 | 主要对象 | 位置 |
| --- | --- | --- |
| 身份与配置 | users、teams、memberships、invitations、sites、aliases、goals、segments、annotations | SQLite |
| 漏斗 | funnels、不可变 funnel_versions、steps/filter AST | SQLite |
| 外部连接 | google_connections、源实例映射、加密凭证、授权范围 | SQLite；加密密钥由运行环境提供 |
| 任务控制 | import_runs、任务请求、outbox、进度镜像、审计 | SQLite |
| 真实行为 | events、sessions、事件属性、收入、接收序号 | 团队 DuckDB |
| 导入汇总 | imported_visitors/sources/pages 等分维度数据集 | 团队 DuckDB，保留 source_id/import_id |
| 发布与覆盖 | ingest_batches、import_manifests、source_coverage、数据水位 | 团队 DuckDB，提交权威记录 |
| 加速结果 | 可验证汇总、漏斗结果、查询缓存 | DuckDB / 有界 Redis 缓存 |

控制面创建任务与 outbox 同事务提交，派发器把请求写入 BullMQ，幂等处理派发重试。批量导入先进入隔离 staging，校验通过后以 DuckDB 事务发布 manifest；SQLite 状态更新失败时可据 manifest 修复，不能再次追加一份数据。

### 查询与历史数据合并

```mermaid
flowchart TB
  R[查询：站点 时间 时区 筛选 指标] --> AUTH[校验团队权限与 API 契约]
  AUTH --> CAP[检查数据源覆盖区间与能力]
  CAP --> RAW[可用原始事件 / 完整维度查询]
  CAP --> AGG[兼容的历史汇总 / 按数据集查询]
  CAP --> NO[不支持的组合 / 返回缺失原因]
  RAW --> MERGE[按独占覆盖区间合并可比较指标]
  AGG --> MERGE
  MERGE --> RESULT[数值 + 来源 + 完整性 + 数据水位]
  NO --> RESULT
```

原始事件与历史汇总分表，避免为了适配分析引擎伪造历史访客和事件序列。每条来源记录包含数据粒度、时区、能力、覆盖区间、源版本、校验摘要。来自不同维度汇总的数据不能互相 JOIN 成不存在的联合明细；不支持的过滤必须说明排除了哪部分历史数据。

次数可在互斥区间相加；比率从分子/分母重算，不能平均每日跳出率。UV 按基线的匿名识别和日期规则计算，不把分组 UV 简单相加冒充全站去重。GA4 的长期去重用户与每日汇总相加存在口径差别，报表标注来源。[P6][P10]

缓存 key 包含团队、站点、权限范围、指标、过滤 AST、时区、时间范围、漏斗版本、导入 manifest 版本及数据水位。客户端不能提供任意 SQL；参数与运算符走服务端白名单编译。DuckDB 汇总优化不得破坏去重、属性组合或漏斗顺序；不能从只有计数的日汇总还原漏斗。

## 6. Plausible 数据迁移

### 两条入口都在 V1

**标准 ZIP/CSV 导入**适合通用迁移。识别官方导出命名与表头，支持访客、来源、页面、入口、出口、事件、地域、设备、浏览器、OS 十类数据集。它们是汇总，不含完整访客事件轨迹。官方格式对自定义属性、收入和组合过滤的支持有限；缺失字段记录为“不具备”，不能默认为零。[P11][P12]

**CE 完整迁移工具**是替换现有自托管实例的主路径。只读读取 PostgreSQL 配置、ClickHouse 原始 `events_v2`、有效会话和已有 imported 数据；以分区文件加 manifest 生成迁移包，目标端流式导入。原系统只在迁移窗口作为数据源存在，运行中的 Evumi 不依赖 PostgreSQL 或 ClickHouse。

| 源数据 | 迁移处理 |
| --- | --- |
| 站点、时区、域名别名 | 建立 source_site_id → Evumi site_id 映射，保留追踪名称 |
| 团队、成员、邀请、Guest | 映射角色并验证最后 Owner；无法安全迁入的登录凭证通过重新登录/重设激活 |
| Goals、Properties、Segments、Annotations | 转换为目标配置；不只保留页面统计 |
| API keys、共享链接、通知配置 | 逐项检查可迁移性；不可复用的凭证提供更换清单，不复制未知加密载荷 |
| events_v2 | 保留事件、属性、访客/会话 id、时间、来源、地域、收入/参与字段；64 位标识用 bigint/字符串处理 |
| sessions_v2 | 按源表引擎及正负 sign 语义还原有效会话，不能把每个物理版本当成一个访问 |
| 已有 imported 数据及元信息 | 连同来源、时段、状态一起迁入；未知来源明确标识，不自动再补拉同段 GA4 |

源 schema 中包含事件属性、收入、参与字段，以及会话 sign；迁移适配器以实际 schema 验证而非假设全部列齐全。[C1][C2]

### 原始历史的顺序限制

CE 事件时间精度及字段不能保证同一时间戳下有真实先后顺序。源数据若没有可靠序号，不能用随机排序制造“严格连续”漏斗。V1 为迁入事件记录 `order_quality`：可靠顺序可完整分析；同时间戳顺序不明的会话，漏斗结果标记不确定，严格模式排除并显示覆盖情况。报表迁移完成不等于全部历史都能精确回算漏斗。

源表也不保证提供全局唯一 event id。迁移以**冻结的导出快照、文件 checksum、分区和行位置**建立幂等身份；重复同一迁移包不会重复入库。重新读取在线源表产生的新快照必须替换对应 staging 分区并重新验证，不能只靠事件内容 hash 去重。

### 导入状态与对账

状态为 `待预检 → 排队 → 读取 → 校验 → 待发布 → 已完成`，另外有 `需重新授权 / 等待限流 / 已暂停 / 失败 / 已取消`。进度依据已确认分区和行数，不虚构总百分比。校验失败保留诊断，不把半成品纳入默认报表。

每站点按日比较 PV、事件数、有效会话数、日 UV、目标完成、来源/页面 Top N；校验时间范围、时区、缺失列与校验和。相同算法应精确一致，确有近似去重或分类差异的项目提供单独差异报告，不以一个总误差百分比掩盖数据遗漏。

大包以流式解压/解析和有界批次写入，限制解压后大小、成员路径和临时磁盘；BullMQ 只放文件引用与任务 id，不放整个 CSV 内容。撤销导入按 import_id 取消发布并清理对应数据，不触碰原生事件。

## 7. Google OAuth 授权导入 GA4

用户操作与 Plausible 一致：点击“从 Google Analytics 导入”，在 Google 页面授权，选择账户和 Property，确认导入范围，再查看后台进度。无需用户手工导出 CSV，也不要求用户提供 Google 账号密码。

### 已核对的 Plausible 实现

CE 的 Google 模块区分 Analytics 与 Search Console scope，使用授权码及 offline token；GA4 模块列出账户/Property，按报表类型拉取并记录分页 offset，遇到配额或连接失败可续传。报表分别请求日汇总、来源、页面、入口、事件、地域、设备、浏览器和 OS。实现并不是下载所有原始事件。[C3][C4][C5]

Evumi 采用相同用户流程与公开 Google API，分页建议从 5,000–10,000 行起按内存调节，不照搬源实现的 200,000 行单页设置。固定排序与日期分片用于稳定续传，Google 的响应仍可能随历史修订变化，因此重跑日期采用替换而非累加。

```mermaid
flowchart TB
  A[站点设置：从 GA4 导入] --> B[创建绑定用户与站点的一次性 state]
  B --> C[Google OAuth / analytics.readonly]
  C --> D[回调校验 / 交换并保存加密 token]
  D --> E[Admin API / 账户与 Property 列表]
  E --> F[选择 Property / 读取时区 / 预检日期]
  F --> G[预览来源覆盖与冲突 / 确认导入]
  G --> H[BullMQ / 日期与报表分片]
  H --> I[Data API / runReport 分页]
  I --> J[校验与 staging / 保存检查点]
  J --> K[DuckDB 发布 manifest / 完成对账]
  I -.配额或网络失败.-> RETRY[退避重试 / 从检查点续传]
  RETRY --> I
  I -.授权失效.-> REAUTH[提示重新授权 / 保留进度]
  REAUTH --> C
```

### 授权与任务边界

部署者配置 Google OAuth Web 应用的 Client ID、Client Secret、精确回调地址，并启用 Analytics Admin API 与 Data API。终端用户只完成网页授权。需要离线访问以完成长任务；登录 Google 与“授予读取 GA4 的权限”是不同动作。连接团队资源前后都检查当前用户的站点权限。[G1][G2][G3]

随机 state 绑定登录会话、团队、站点与到期时间，并且一次性使用；采用受支持的官方客户端流程和 PKCE 能力。refresh token 服务端加密存储，队列只存 connection_id。401 尝试刷新，授权被撤销时停止并提示重新连接，429/配额不足退避，403 不无限重试。断开连接后停止后续读取，已发布历史数据保留，删除历史导入需单独动作。

### 字段与指标映射

| Google 数据 | Evumi 历史报表中的用途 |
| --- | --- |
| `date`、Property timezone | 原始报告日期与时区；汇总日期不能无损转换成另一时区的小时数据 |
| `totalUsers`、`sessions`、`screenPageViews` | 每日访客、访问、PV；保留 Google 来源标识 |
| `sessions - engagedSessions` | GA4 来源的 bounce 数，不能声称与原生 Plausible 判定相同 |
| `userEngagementDuration` | GA4 engagement 时长；与原生访问时长分别说明定义 |
| `sessionSource`、渠道、campaign 等 | 来源与营销报表；不同 scope 的字段不能随意混配 |
| `pagePath`、`hostName`、`landingPage` | 页面与入口；Property 跨多个站点时明确预检，默认整体导入到一个站点 |
| `eventName`、`eventCount`、可用属性 | 事件/目标汇总；排除 page_view 等内部统计事件的重复计数 |

字段组合通过 Google metadata/compatibility 检查；记录 `subjectToThresholding`、sampling、数据丢失/聚合行等响应元数据。受阈值限制的报告不能标为精确全量。按 Property 与项目管理 token 配额；低内存部署默认一个活跃导入分片。[G3][G4][G5]

### 可以和不可以得到的数据

V1 OAuth 路径导入 Google 可返回的历史报表，不承诺恢复被删除的数据。保留期限与 API 返回能力分别探测，不能简单认为整个 GA4 只剩 14 个月。普通 Data API 不提供可重放的逐用户事件序列；其导入结果支持历史趋势和维度分析，不能直接计算新定义的顺序漏斗。[P10][G3]

如果将来需要 GA4 历史事件漏斗，可增加用户已有 BigQuery Export 的事件适配器；这是额外的数据来源与授权，不能由 OAuth 报表导入替代，也不能补回从未导出的原始事件。本次已确认的 Google 首版入口是 **GA4 应用授权导入**，不把 BigQuery 作为其前置条件。[G6]

Search Console 使用独立的只读授权和资源选择，作为持续查询/缓存集成；其搜索词数据不参与 GA4 历史报表的覆盖竞争。[P13]

## 8. 多来源防重复规则

这是迁移放行条件。Plausible 历史中可能已经含 GA4 导入；再次授权同一 Google Property 时只允许补缺失区间，不能把同一批历史访问叠加。

1. 每个站点维护按数据集、来源、时区与区间记录的 coverage ledger；区间明确为半开，日期导入使用源报表时区。
2. 原始 Plausible 和 Evumi 原生事件按明确切换时刻分工。回放或影子数据有独立来源标签，不进入默认统计。
3. 仅有日汇总的来源按完整自然日划界，不能拿整天汇总再加同一天的半天原生事件。已有高质量原始数据优先，日期边界在导入预览中展示。
4. 同 Property/相同源站点/相同日期和数据集的重复导入默认拒绝或复用已有结果；覆盖操作先预览差异，再原子切换 manifest。
5. 来源不明的旧 CSV 在重叠区间不能自动与 GA4 合并；用户明确选来源后再发布。不同 Property 若追踪相同访问，也不能靠不同 Property id 就认为可相加。
6. 日期没有数据要区分“成功拉取且为零”与“尚未拉取/字段不支持”。覆盖进度和各报表完整性分别保存。

示例：GA4 覆盖 2023 年，Plausible 原生覆盖 2024 年至切换前，Evumi 从切换时刻接收；Plausible 包中的同一段 2023 年 GA4 只导入一份。用户可查看每段来源并撤销指定导入。

## 9. 转化漏斗增强

新版 Plausible 已有顺序、严格连续、可跳步漏斗。Evumi V1 三种都做，同时解除“先建 Goal 才能组成漏斗”的使用步骤，允许直接以页面或事件加属性条件定义。[P7]

| 模式 | 判断规则 | 展示要求 |
| --- | --- | --- |
| 顺序 | 所有步骤按序发生，中间可有其他事件 | 步骤到达数单调不增，可算相邻转化和流失 |
| 严格连续 | 必须在合格的行为序列中连续发生 | 非行为心跳不作为步骤；其他页面/自定义事件是否打断按固定规则验证 |
| 可跳步 | 首尾必需，中间步骤可缺失 | 中间到达数可不单调；以首步为分母，不能按相邻差值制造负流失 |

### 首版编辑和分析能力

支持 2–8 步、命名、搜索已收事件、页面精确/前缀匹配、属性条件、拖动与键盘排序、复制、版本化保存和历史回算。首版属性条件含相等/不等/包含/存在，以及有明确类型的数值比较；条件组的 AND/OR、缺失值和大小写有统一规则。尚未接收到的事件可保存，但显示“暂无此事件”。

提供整体/逐步转化、流失、完成耗时中位数/P90、日期比较、入口来源/设备/国家等拆分；有收入事件时按币种展示步骤收入。路径探索可把选定路径保存为漏斗，发现问题后再持续监控。

```mermaid
flowchart TB
  DEF[选择站点 / 页面事件 / 属性 / 模式窗口] --> SAVE[校验并保存不可变定义版本]
  SAVE --> Q[权限 + 日期 + 来源能力检查]
  Q --> RAW[读取具备顺序信息的原始事件]
  Q -.只有汇总或顺序不明.-> LIMIT[说明可分析范围与缺失原因]
  RAW --> SESSION[按站点 会话 稳定顺序分组]
  SESSION --> MATCH[按顺序 / 严格 / 可跳步规则匹配]
  MATCH --> AGG[到达数 转化 耗时 收入与分组]
  AGG --> VIEW[TanStack Charts + 数值明细]
  LIMIT --> VIEW
```

### 计数和可回算边界

默认按同站点、同会话计算，UI 标为“会话转化”。为对齐 Plausible 报表，另提供“日访客去重”视图：先验证路径发生于同一会话，再按站点日访客键去重，不能把不同会话的零散步骤拼成完成。比较时保持计数模式一致。

同一计数单位最多贡献一次入口/完成。兼容模式默认使用完整会话，另可设置 5/15/30/60 分钟窗口；窗口从入口起算，不与 30 分钟无活动会话过期混淆。首步多次出现时维护候选起点，任一有效路径完成即可，避免只取最早首步导致后续有效路径漏计；实现以有界状态机/SQL 验证其性能。

筛选区间限定入口，可读取结束后一个合法完成窗口内的事件。尚未结束的会话或队列积压标为未成熟数据；长期活跃会话有可观察的资源保护边界，不静默截断。每步必须匹配不同事件；非交互事件与心跳按其语义处理。匿名日访客身份不支持跨设备或长期精确用户归因，首版不宣称 7/30 天身份漏斗。

定义修改生成新版本，预览采用短扫描预算和防抖；正式历史查询可排队，结果标明版本、时间和水位。缺失分母显示 `—`，未知事件显示无数据，计算失败显示失败；都不能用零掩盖。

## 10. UI 与交互

沿用 Fluxship skill 的组件职责与验证方法，复用 meme 的共享 UI 组件实现；视觉与页面组织以 Plausible 为准。使用系统 sans 字体、灰白背景、indigo 主要动作、6px 小圆角。普通卡片无阴影、无外描边；首页为团队站点列表，统计页使用顶栏。数据图表使用少量稳定颜色，图形不承担未经计算的数据含义。

TanStack Charts 统一绘图；TanStack Table 保留行为、重做字号行距和对齐。表格用 12px 表头、14px 正文、右对齐等宽数字，去掉旧表头的过小字号和全大写字距。组件按依赖闭包精简，只在 Evumi 中清理；不改动原 meme/Fluxship 项目。[U1]

核心导航：概览、页面/来源、事件/属性、Goals、Funnels、Explore、导入导出、团队与设置。导入中心能查看来源覆盖、任务、授权状态和对账结果。漏斗空态保留“新建转化漏斗”入口，创建页同时展示步骤与结果预览，不使用截图中无信息的大色块。

历史汇总不支持某筛选时，界面解释对应日期为何被排除；导入数据并非全部可用于 Funnels/Explore。主报表、分享、API、导出都保持相同能力边界。

## 11. Docker 部署与资源预算

提供 `compose.yaml`：app + analytics + Redis；以及 `compose.external.yaml`：app + analytics，连接外部 Redis。两者都可用 `SQLITE_PATH` 挂载已有本地数据库文件。SQLite 不当成远程 SQL 服务使用；远程 libSQL/Turso 如需支持要另做驱动验证，不把文件路径伪装成网络数据库连接。

基础配置包括：`BASE_URL`、`SQLITE_PATH`、`REDIS_URL`、`DUCKDB_DATA_DIR`、`DUCKDB_TEMP_DIR`、`STORAGE_BACKEND`、内部鉴权密钥、Google OAuth 配置、可选 SMTP/Slack 与对象存储配置。容器默认只公开 app 端口，analytics 与 Redis 放内部网络；迁移任务不能持有可写的源数据库账户。

初始小规格目标为 **整套服务在 1 GiB 容器总预算内可稳定工作**，这是压测目标而非已实现保证。建议 app 预算约 256 MiB、analytics 512 MiB、Redis 192 MiB，并保留余量；宿主机 OS 和其他业务另计。DuckDB 初始 memory_limit 256 MiB、threads=1，单个重查询和单个导入分片；查询与导入不能各自无限并发。

使用单进程数据库实例/有界 attach 管理，把内存预算当作全局限制。若多个实例各自配置 256 MiB，会随着团队数放大；上线前验证空闲团队关闭、缓存释放与同时活跃团队上限。磁盘 spill、导入暂存和对象存储缓存都要有上限。默认 local 模式测试通过后，再分别测 R2 模式。

候选验收负载：10 个团队、50 个站点、100 万历史事件、20 events/s 持续写入、100 events/s 的 60 秒突发、1 个仪表盘用户与后台导入并行。24 小时观察无 OOM、无无故丢数；正常负载入队响应 P95 ≤ 300ms，数据可见延迟 P95 ≤ 5s，最近 30 天概览缓存命中 P95 ≤ 1s，未命中 ≤ 3s，复杂漏斗允许异步返回任务。阶段 0 依据实际业务量修订数据规模，并保留 4c8g 机器回归测试；不能以降低数据量掩盖未达标。

## 12. 实施阶段与交付门槛

| 阶段 | 工作与交付物 | 依赖 | 放行标准 |
| --- | --- | --- | --- |
| P0 基线与验证 | 源实例功能清单、版本冻结、协议 fixtures、样例迁移包、指标字典；Bun/native driver 与低内存原型 | 无 | 确认可替换范围；CSV/GA4/原始迁移样本跑通；存储写入与恢复可行 |
| P1 工程与权限 | workspace、Docker 两种部署、SQLite migration、Better Auth、团队站点/Guest 权限、UI skill 接入 | P0 | 外接 Redis/文件 SQLite 可启动；直接调用接口无法跨团队读取 |
| P2 接收与存储 | 原版 JS 托管/路由映射、Events API、BullMQ 微批、DuckDB 单写入、会话与幂等、水位 | P1 | 真实 tracker 用例通过；worker 提交前后崩溃重试不重复；队列失败不假成功 |
| P3 报表与 API | 指标、维度、Goal/Property、过滤/分群/注释、实时、Stats v1/v2、Sites API、导出 | P2 | 同一确定性事件集与基线逐项对账；旧客户端契约回放通过 |
| P4 Plausible 迁移 | CSV/ZIP、CE 配置+事件+有效会话+已有导入、staging/manifest、覆盖账本、撤销与对账 | P1–P3 | 同一包重复导入不重复；已导入 GA4 不重计；完整源样本迁移结果可解释 |
| P5 Google 导入 | OAuth、Property 列表、只读分页、checkpoint、配额/授权恢复、报告完整性；Search Console | P1、P3、P4 | 用真实 Google 授权导入一段历史；重启续传；授权撤销/恢复与重复日期测试通过 |
| P6 漏斗与探索 | 三种模式、两种计数视图、版本化定义、属性条件、比较/耗时/收入、前后向路径探索 | P2–P5 | 顺序/重复/缺失/时间边界正确；汇总历史不产生伪漏斗；大查询有界 |
| P7 完整工作台 | Plausible 在线演示页对齐、表格重做、Charts、分享/嵌入、团队汇总、通知、账户/站点设置 | P1–P6 | 真实认证页面的桌面/手机/暗色/键盘验收；完整 F01–F18 功能逐项签收 |
| P8 压测与迁移演练 | 内存、积压、磁盘、故障恢复、备份还原、生产规模迁移副本、影子对账 | P2–P7 | 资源目标与数据完整性过关；恢复演练成功；可回退方案实际走通 |
| P9 正式切换准备 | 最终映射、切换脚本、检查清单、迁移报告、差异清单 | P8 | 所有必需功能和外部集成验收通过，形成可执行的切换包供确认 |

UI 开发可和服务端并行推进，但任何阶段完成都不代表 V1 已达到替换标准。正式迁移切换是后续独立执行动作；本次任务交付文档和实施计划。

### 关键测试集

- 兼容：真实 Plausible JS、代理脚本路径、text/plain、SPA、属性、收入、非交互、机器人/排除、API 错误与限流响应。
- 存储：批次重复、入库提交前后崩溃、重启会话恢复、队列积压、磁盘满、并发查询与团队隔离。
- 导入：gzip/ZIP/CSV、特殊字符、缺列、超大文件、分片中断、重复包、未知来源、重叠日期、撤销和重新发布。
- GA4：空 Property、无权限、日汇总口径、阈值/抽样、分页边界、429、token 过期、重新授权、数据后补修订。
- 漏斗：`A→B→C`、`A→X→B→C`、`B→A→C`、多起点、重复步骤、跳步非单调计数、窗口超时、同时间戳不确定、跨时区和版本变更。
- 运维：本地和外接 Redis 两种 Compose、SQLite/分析库一致性恢复、只读源迁移、冷缓存/R2 延迟、1 GiB 档和实际机器压力。

## 13. 从 Plausible 切换到 Evumi

```mermaid
flowchart TB
  A[盘点版本 功能 数据量与已导入来源] --> B[备份 / 还原验证 / 固定源映射]
  B --> C[导入历史快照与配置]
  C --> D[影子接收 / 独立来源标记 / 指标对账]
  D --> E{功能与数据验收通过}
  E -->|否| FIX[修复 / 重跑分区 / 保持原服务]
  FIX --> D
  E -->|是| F[确定切换时刻 / 短暂排队或单点路由]
  F --> G[收尾增量 / 更新脚本或反向代理映射]
  G --> H[验证真实事件 报表 导入数据 与权限]
  H --> I{运行稳定}
  I -->|否| R[路由回旧服务 / 对账切换后新增数据]
  I -->|是| J[保留回退副本 / 单独决定旧服务退役]
```

优先保留现有追踪域名与脚本路径，通过反向代理改路由接入 Evumi，使已安装的原版 JS 继续工作。若必须换域名，只改接收配置；不要求重写所有自定义事件调用。当前按站点生成的脚本 URL、旧扩展脚本 URL、缓存策略、`data-api`/endpoint 配置均纳入路由映射检查。

影子流量在 ingress 处复制一次并赋予关联 id，放独立数据源；不可同时把历史导入和影子事件加进正式指标。切换时刻处理前后两端数据归属，先排空或建立持久化缓冲，再发布最终覆盖 manifest。无可靠源事件 id 时，使用完成的分区快照和明确边界完成去重，而非模糊时间重叠后猜测。

新旧系统的匿名访客盐和会话状态未必可共享；切换跨越活跃会话时可能拆分。演练中明确会话边界方案与影响，不承诺仅切 DNS 就精确连续。回退时必须对账 Evumi 在切换后独有的事件；必要时导出迁移格式或按明确授权回放，单改路由不能自动补回旧系统的数据空洞。

运行稳定和备份可恢复后，再单独处理旧服务退役；正式数据保留期限与恢复目标在 P0 固定。不可先删旧库再做历史对账。

## 14. 首版完成定义

V1 只有同时满足以下条件，才可称为“可替换 Plausible”：

1. F01–F18 中所有约定项都有实现与证据；源实例正在使用的功能没有未解释缺口。
2. 原版 JS 和公开 API 的既有接入能工作；更换凭证/路径的项目已明确列出。
3. Plausible 历史和已有 Google 历史完成迁移对账，GA4 OAuth 独立导入通过真实授权验证。
4. 汇总与原始数据有明确边界，覆盖去重可靠；图表、导出、API、漏斗不伪造缺失能力。
5. 三种漏斗模式和路径探索可用，真实事件能完成从定义到分析的闭环。
6. 权限、备份恢复、故障重试、Docker 部署和内存目标通过测试；生产规模演练及回退方案可执行。

### 启动实施前需落定的输入

不影响现在评审设计：源实例的实际 digest 与启用功能、站点数/日事件量/保留期、ClickHouse/PostgreSQL 只读导出通道、Google OAuth 应用配置、实际生产规格和停机/回退窗口。在 P0 获取这些信息；不以未知信息替用户承诺零损耗或内存指标。

## 15. 参考资料与源码定位

资料核对日期为 2026-10-14；在线文档可能继续更新，实施时固定版本和契约样本。采用接口和行为参考，若直接复用源代码须保留对应许可证；原版 tracker 单独保留其许可证与版本，不把不同目录的许可视为相同。

- [P1 Plausible CE v3.2.1](https://github.com/plausible/analytics/releases/tag/v3.2.1)
- [P2 Plausible 功能文档目录](https://plausible.io/docs)
- [P3 Events API](https://plausible.io/docs/events-api)
- [P4 Stats API](https://plausible.io/docs/stats-api)
- [P5 Sites API](https://plausible.io/docs/sites-api)
- [P6 指标定义](https://plausible.io/docs/metrics-definitions)
- [P7 漏斗分析](https://plausible.io/docs/funnel-analysis)
- [P8 路径探索](https://plausible.io/docs/user-journeys)
- [P9 用户与角色](https://plausible.io/docs/users-roles)
- [P10 Google Analytics 导入](https://plausible.io/docs/google-analytics-import)
- [P11 CSV 导入规范](https://plausible.io/docs/csv-import)
- [P12 数据导出](https://plausible.io/docs/export-stats)
- [P13 Search Console 集成](https://plausible.io/docs/google-search-console-integration)
- [C1 CE 事件 schema](https://github.com/plausible/analytics/blob/v3.2.1/lib/plausible/clickhouse_event_v2.ex)
- [C2 CE 会话 schema](https://github.com/plausible/analytics/blob/v3.2.1/lib/plausible/clickhouse_session_v2.ex)
- [C3 Google 授权入口与 scope](https://github.com/plausible/analytics/blob/v3.2.1/lib/plausible/google/api.ex)
- [C4 GA4 分页与续传](https://github.com/plausible/analytics/blob/v3.2.1/lib/plausible/google/ga4/api.ex)
- [C5 GA4 报表字段](https://github.com/plausible/analytics/blob/v3.2.1/lib/plausible/google/ga4/report_request.ex)
- [C6 GA4 导入适配器](https://github.com/plausible/analytics/blob/v3.2.1/lib/plausible/imported/google_analytics4.ex)
- [G1 Google 服务端 OAuth](https://developers.google.com/identity/protocols/oauth2/web-server)
- [G2 Analytics Admin accountSummaries](https://developers.google.com/analytics/devguides/config/admin/v1/rest/v1beta/accountSummaries/list)
- [G3 Analytics Data runReport](https://developers.google.com/analytics/devguides/reporting/data/v1/rest/v1beta/properties/runReport)
- [G4 Google API 配额](https://developers.google.com/analytics/devguides/reporting/data/v1/quotas)
- [G5 GA4 报告元数据](https://developers.google.com/analytics/devguides/reporting/data/v1/rest/v1beta/ResponseMetaData)
- [G6 BigQuery 事件 schema](https://support.google.com/analytics/answer/7029846)
- [S1 DuckDB on object storage 原文](https://dentiny.github.io/posts/duckdb-on-object-storage/)
- [S2 duckdb-object-storage 配置与一致性](https://github.com/dentiny/duckdb-object-storage)
- [S3 BullMQ 生产配置](https://docs.bullmq.io/guide/going-to-production)
- [S4 Redis 持久化](https://redis.io/docs/latest/operate/oss_and_stack/management/persistence/)
- [U1 TanStack Charts](https://tanstack.com/charts/latest/docs/overview)

本地工程依据：`packages/ui`；UI 规则依据：`.agents/skills/evumi-design-system/`。Umami 用于参考事件/会话分层，Matomo 用于参考历史归档与后台报表任务，不迁入各自全量运行时。


## 实施中的 UI 修正 · 2026-10-14

用户明确要求首页入口与 Plausible 一致，废止前文固定侧栏工作台建议。路由为登录 → `/sites` 团队站点列表 → `/:domain` 统计页；首页不自动选站点。页面布局和密度对照 Plausible，基础组件直接复用 meme 当前 UI package，主题 token 按 Plausible 统一调整。用户进一步要求先修改 skill，普通卡片无阴影、无外描边，hover 不加阴影或位移。当前手写控件、独立卡片边框和额外装饰需要替换；图表继续使用 TanStack Charts。
