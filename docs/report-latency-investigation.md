# 报表接口延迟调查（2026-10-31）

分支 `perf/report-latency-investigation`，未推送、未发布。本轮没有访问生产环境，生产侧数字均来自浏览器观测；下文的本地数字来自隔离基准 `packages/analytics/bench/report-latency.ts`（临时目录、合成数据、两个团队，DuckDB 128MB / 1 线程 / maxAttached 4，Apple M4 原生，无 gVisor）。

复现：`bun packages/analytics/bench/report-latency.ts 10000 365`（每天 1 万事件 × 365 天 × 2 团队）。

## 结论

### 已证实的主因：单连接 FIFO 把一页卡片排成串行队列

分析进程只有一个 DuckDB 连接和一个串行门。一页同时发出约 8 个卡片请求，每张卡的完成时间 = 前面所有卡执行时间之和 + 自身执行时间。生产上 overview 7.75 s、其他卡 4.8–7.75 s 呈阶梯分布，与这一模型一致；本地基准里，最后一张卡的等待时间也等于前面各卡执行时间之和。

### 已证实的次因

1. **分母（totals）重复计算。** 每个 breakdown 卡都会重算同一个范围的总访客数作为百分比分母，`goals()` 还会再算一次。一页 28 天的请求里有 7 条分母查询，耗时 428 ms，占全部 SQL 时间的 47%，是单项最大的开销。
2. **取消没有传递。** 浏览器、app 路由处理、app → analytics 内部 HTTP、DuckDB 队列，这几层都不传取消信号。切换站点或筛选后，旧页面的请求仍会在新页面前面执行完。本地基准中，B 站页面完成时间从 900 ms 翻倍到 1808 ms。
3. **轻查询排在重查询后面。** current-visitors 和 health 的成本固定，但仍要排在整页报表之后，这也解释了 current-visitors 偶尔要 238 ms。
4. **空闲 handoff 轮询。** 每个实例每 20 ms 用 `readFileSync` 读一次 ownership 文件（每秒 50 次，每次约 4 个 syscall）。本地两个实例空闲时占单核 2.27%。这不是报表慢的主因，但会在 gVisor 下持续消耗 CPU 配额。

### 未证实（需要生产只读数据）

- 生产单查询耗时约为本地的 15–35 倍（countries 约 500 ms，本地约 64 ms）。gVisor、CPU 型号、1 CPU 配额节流和真实数据量各占多少，没有测量。需要在慢请求期间采集 `cpu.stat` 的 `nr_throttled` / `throttled_usec` 增量。
- 非 owner 转发、内部网络、公网各自的耗时。
- app 客户端在 handoff 断连时的重试（20 s 截止）是否发生过；重试没有日志。
- spill 是否发生（128 MB 下 28 天聚合是否落盘）。
- 迁移模式残留：若 `EVUMI_MIGRATION_MODE=source` 仍开启，每批 ingest 都要额外写 journal，并占用串行门。
- ATTACH 抖动：活跃团队数超过 `maxAttached`（4）时，会反复 ATTACH/DETACH。

**"迁移到 Berth 导致变慢"目前没有被证实。** 已证实的放大机制（串行队列、分母重复、取消缺失）在迁移前的代码里就存在。迁移可能改变了单查询的绝对耗时（gVisor、1 CPU 配额），但这一点需要用上面的数据确认。

### 两次 countries 请求

地图 tab 请求 `limit 250`，国家列表 tab 请求 `limit 9`，缓存键不同，所以是两条独立查询；同一时刻只有当前 tab 会发请求。改动后两者共享分母，但维度聚合仍然各算一次。建议列表也取 250 条，在客户端截取前 9 条。这一项未实现。

## 改动（本分支）

| 层 | 改动 |
|---|---|
| `packages/analytics` | 串行门拆成 light / read / write / background 四条车道，仍是单连接、单写者：同一时刻只执行一个操作。写入最多等 1 s，后台 bot 写入最多等 10 s，到期后插队，避免被饿死。读请求带请求信号：排队中被取消就直接出队（499）；执行中被取消则调用 `connection.interrupt()`。 |
| `packages/analytics` | 同一已提交状态下，相同分母共享一次计算。缓存键包含 db、site、时间范围、时区、粒度、导入开关、筛选和目标定义，再加上"写代数"：任何写入或迁移操作完成后旧条目立即失效，最多保留 32 条。返回值做 `structuredClone`，计算失败则删除条目。 |
| `apps/analytics` | 每个 HTTP 请求的 `request.signal` 进入队列上下文。 |
| `apps/server` | 报表路由给每个请求绑定 `request.signal`（`ReportService.forRequest`），一直传到内部 fetch。 |
| `apps/web` | `api()` 接收 signal；17 处报表 queryFn，以及 overview / 对比查询，改为使用 TanStack Query 的 signal。 |
| `packages/shared/handoff` | 空闲轮询从 20 ms 改为 1 s（`idlePollMs`）。准入阶段的循环每 20 ms 主动检查一次。凡是把 ownership 交给另一个实例（激活失败回滚、停止回滚），都会向目标发送带鉴权的 `/_evumi/wake` 立即唤醒。唤醒只触发重新读取 ownership 记录；安全性仍然依靠 CAS + mkdir 互斥 + DuckDB 文件锁。 |

统计口径不变。数据新鲜度：共享分母只在没有新写入完成时复用，任何一次写入完成后都会重新计算。

## 测量（本地，28 天范围，每次 burst 用不同的 `end`，分母为冷计算）

| 场景 | 原实现：整页完成 | 改动后：整页完成 | 减少的环节 |
|---|---|---|---|
| 今日范围，整页并发 | 397 ms | 232 ms | SQL（分母去重）→ 排队 |
| 28 天，整页并发 | 900 ms | 535 ms | 同上：分母 SQL 从 7 条 / 428 ms 降到 1 条 / 61 ms |
| 28 天 + 每 100 ms 一批 ingest | 981 ms | 610 ms | 同上；写入仍按时完成（4 批） |
| 切换站点，旧请求未取消 | 1808 ms | 1077 ms | 分母去重；current-visitors 走 light 车道 |
| 切换站点，旧请求被取消 | 不支持 | 545 ms | 排队：A 的 8 个请求全部 499，执行 0 条 SQL |

28 天改动后的单卡执行与排队时间：

| 卡片 | 排队（ms） | 执行（ms） | 总计（ms） |
|---|---:|---:|---:|
| overview | 0 | 163 | 163 |
| current-visitors | 163 | 26 | 189 |
| sources | 189 | 67 | 256 |
| pages | 256 | 102 | 358 |
| countries（地图） | 358 | 64 | 422 |
| browsers | 422 | 64 | 486 |
| events | 486 | 34 | 520 |
| goals | 520 | 15 | 535 |

current-visitors 的排队时间最多是一个正在执行的操作（门不可抢占）；它不再排在整页报表之后。

空闲 CPU（2 个 handoff 实例，同一进程，10 s 窗口，原生环境）：

| 空闲轮询间隔 | CPU 时间 | 占单核比例 |
|---|---:|---:|
| 20 ms | 226.6 ms | 2.27% |
| 1 s | 36.0 ms | 0.36% |

gVisor 下 syscall 更贵，生产收益预计更大，但未测量。

**按生产比例粗估：** 生产单查询约为本地的 15–35 倍。结构性改动预计能把整页时间缩短约 40%，同时消除切换和刷新时被丢弃的旧请求排在前面的问题。但如果单查询本身的耗时不下降，整页仍是秒级。下一步取决于 `cpu.stat` 节流数据。

## 验证

- `bun run check`：通过。
- `bun test`：562 pass / 32 skip / 0 fail。
- `bun run build`：通过，含 web 生产构建。
- 新增 `packages/analytics/src/scheduler.test.ts`，覆盖：
  - 车道优先级、写入老化插队
  - 排队中取消（499、不执行、不阻塞后续请求；写入不受客户端断开影响）
  - 已取消的请求直接拒绝
  - 执行中取消会中断查询，之后连接仍可用
  - ingest 之后分母刷新
  - 跨站点 / 跨团队隔离
  - close 会等待队列排空
- 新增 `apps/server/src/services/report-cancellation.test.ts`：浏览器断开会中止转发出去的 analytics fetch。另外单独验证过：Bun 在客户端断开时会中止 `request.signal`。
- `handoff.test.ts` 新增两项：
  - 在 `idlePollMs=60000` 下，迁移、停止回滚、激活失败回滚都在 2 s 内完成，且始终只有一个 owner。去掉 wake 后该测试超时，证明 wake 是必要的。
  - wake 必须携带密钥，且不会改变 ownership 记录。
- 原有 21 项 handoff 测试全部通过（单写者、排空、回滚、fencing）。

## 修复优先级

1. 本分支：车道调度、分母共享、端到端取消。这些处理的是已证实的放大机制。
2. 本分支：handoff 空闲轮询改为 1 s，加 wake 唤醒。
3. 生产只读采集，确认单查询的绝对耗时：
   - 慢请求期间 `cpu.stat` 节流增量
   - `EVUMI_MIGRATION_MODE` 与 native 迁移阶段
   - `attachedTeams` 与活跃团队数
   - spill 目录内容
   - 部署后 health 的 `queued` / `cancelled` / `sharedTotals`
   - Berth ingress 是否在客户端断开时中止上游请求
4. 依据第 3 步的数据再决定：
   - countries 单次 250 条查询后在客户端截取
   - overview 时间序列与总数合并
   - 是否需要预聚合
   - 是否调整 CPU 配额（必须先有节流证据）
