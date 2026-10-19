# 采集顺序与故障恢复

> Updated Evumi clients additionally support [bounded browser retries and per-event deduplication](delivery-retries.md). Deploy the matching collector and analytics first. The older-client limitations below still apply to original Plausible scripts and old SDKs.

2026-10-15：修复 BullMQ 延迟重试可能被后续批次超越的问题。分析进程仍是唯一 DuckDB owner；不允许通过增加 worker 副本绕过该约束。

## 提交协议

1. App 在有界微批中生成稳定批次 ID。BullMQ job 与 FIFO 顺序记录在同一个 Redis `MULTI/EXEC` 中写入，成功后才返回 202。
2. `WATCH` 顺序列表和队列元数据，原子检查最多 2000 个未提交批次。并发入队或消费改变状态时重试，竞争持续则返回 503，不越过容量边界。
3. Worker 只能消费顺序列表的队首。BullMQ 先调度到后续批次时，将其延后，不消耗数据写入的重试次数。
4. DuckDB 同事务写事件、会话和批次幂等标记，提交成功后才推进 Redis 队首，并在原 job 上记录提交标记。
5. 数据库暂时不可用时保留队首，指数退避（最长 30 秒）后自动重试；已入队数据不会丢弃，新的事件仍可进入有容量的队列。
6. 随后 BullMQ 完成 job。提交标记随该 job 的完成保留策略清理；未提交队首和失败 job 不自动过期。

批次入队顺序是此协议的顺序边界；批次内仍按接收时间及稳定序号处理。单 App 的微批发送串行化。跨独立 App 的客户端到达时间不存在统一时钟，本协议不宣称还原客户端实际发生顺序。Redis 与 DuckDB 必须按一致边界备份恢复。

| 故障点 | 恢复方式 |
|---|---|
| 入队事务前 | 不返回成功；客户端可重试 |
| 入队成功但 HTTP 回包丢失 | 服务端没有来自旧版 tracker 的稳定重发 ID，不能把内容相同的再次请求静默去重 |
| 写入前或事务中崩溃 | 原队首继续阻挡后续批次；BullMQ stalled 恢复后重放 |
| DuckDB 提交后、Redis 标记前崩溃 | 重放原批次，DuckDB 幂等判断不再追加；再推进队首 |
| Redis 标记后、BullMQ 完成前崩溃 | 重放时识别已提交标记，不重复写入 |
| 临时存储 I/O、HTTP、连接或内存不足 / 服务繁忙 | 保留队首并退避重试；入口继续缓冲，恢复后按顺序补写 |
| 不可恢复的数据错误 / stalled 超限 | 保留批次，暂停该团队分区的消费；入口仍可缓冲到容量上限，修复后人工恢复 |
| 缺失顺序记录或 job | 停止处理，需要恢复数据；不会凭时间戳猜测顺序或跳过 |

持久化保证取决于 Redis 配置。Compose 已改为 AOF appendfsync always + noeviction，避免默认 everysec 的约一秒落盘窗口；外接 Redis 必须单独核实持久化配置。此协议不替代磁盘可靠性与备份。Redis/磁盘满及 24 小时压力验收尚未完成。每个团队独立队列及账本；默认一个分区。失败团队不再阻挡其他团队，健康检查保留其他团队服务能力。运维必须监测 blockedQueues 和 failed，而不只看 HTTP ready。只有达到容量或账本损坏无法安全入队时才拒绝新事件。消费者暂停本身不等于入口关闭。数据库资源仍共享同一个受限实例。

## 运维命令

在具有同一 `REDIS_URL` 的 App 容器或宿主环境运行，不输出事件内容或用户凭证：

```sh
bun run scripts/ingest-queue.ts status
bun run scripts/ingest-queue.ts status --team=TEAM_ID
```

输出等待、活动、延迟、失败数，未提交批次数、队首状态和暂停状态。先修复磁盘/数据库/代码问题，再执行：

```sh
bun run scripts/ingest-queue.ts retry-failed --team=TEAM_ID
```

指定团队后逐分区恢复；不指定 --team 时仅处理旧 v1 队列，不会恢复所有团队。该命令保持暂停，按每批最多 50 个 job 重置失败重试次数，最后恢复队列。实际写入次序仍受队首约束；缺失 job 或没有顺序记录的旧 job 会拒绝恢复。不要手动删除队首、清空队列或设置 `removeOnFail` 来恢复绿灯。

## 从 v1 全局队列升级为团队队列

新版本保留 v1 consumer 用于恢复，但新入队发现 v1 未排空会明确拒绝。必须停止旧 App 接收、排空 v1，再启动新 App；不可混跑，否则旧 App 可能在排空检查后继续写 v1，破坏同站顺序。现有 DuckDB 团队库格式保留。团队分区参数首次路由后固定，不能依靠修改环境变量在线重分片。

## 从旧开发版升级

旧版没有顺序账本，不能滚动混跑新旧采集代码。先构建新镜像，停止旧 App 接收，让旧 analytics 排空等待/活动/延迟/失败批次，再同时切换 App 与 analytics。不要清空 Redis。若存在失败批次，先使用旧版本修复并排空；无法排空时保留原环境与数据，不强行升级。

本地演示实例升级前已停止 App，并检查 wait/active/delayed/failed/paused 全为 0 后切换。未来正式迁移仍需独立放行。

## 验证

`packages/queue/src/order.test.ts` 使用独立 Redis 容器和临时 DuckDB 目录；每次随机队列命名，无 FLUSHDB/FLUSHALL。

```sh
EVUMI_QUEUE_TEST_REDIS=redis://127.0.0.1:PORT/0 bun test packages/queue/src/order.test.ts
```

专项测试覆盖：延迟失败重试、提交后丢失确认、提交前/后 SIGKILL、Redis 标记后未完成 BullMQ job、耗尽重试与重启/人工恢复、旧版 job 拒绝处理、并发生产者容量限制。真实 DuckDB 验证 3 个页面归属同一会话，入口/出口正确，严格三步漏斗为 `[1,1,1]`；合法重复点击保留。

这不是 Redis 主机断电、磁盘满、完整备份还原或长时间压力测试的证据。

参考：[BullMQ retries](https://docs.bullmq.io/guide/retrying-failing-jobs)。实现使用固定的 BullMQ 6.3.15 Redis transaction API，升级依赖必须重跑故障测试。

新增团队测试覆盖故障隔离、独立容量、单 worker 轮转、站点分区跨重启固定、跨团队原子入队，以及 v1 排空门禁；缺失 job 数据将关闭对应队列入口，避免接受无法恢复的顺序。存储与批量写入边界见 [duckdb-storage.md](duckdb-storage.md)。

## 数据库故障与流量突发

`/api/event` 未携带 dropped 标记的 202 表示正常事件已经进入 Redis 持久队列，不表示 DuckDB 已完成写入。`/health/ready` 只检查采集所依赖的队列；报表状态单独通过 `/health/reports` 检查。Compose 启动 App 不依赖 analytics 健康，数据库停机或重启时仍能采集。

采集进程限制同时解析/等待入队的请求数为 256，不按 DuckDB 每秒落库速度限制 HTTP 入口。多余并发请求返回 503 和 Retry-After；每团队分区最多 2000 个未提交批次。Redis noeviction 拒绝写入时不能返回 202。原版 Plausible JS 不保证自动重试，因此达到容量仍可能丢失客户端事件，需要按实际峰值和最长故障时间预留队列容量。

Redis AOF 提供持久化，但等待中的队列仍占用 Redis 内存；AOF 不是自动溢写到磁盘的无限队列。一次性突发可以缓冲后排空；持续流入超过处理能力会不断增长。每秒 1 万事件的持续容量未验收，不能从一次 1 万事件突发推导。详见 [压测方法和结果](../benchmarks/README.md)。

Plausible CE v3.2.1 的 [Embedded persistor](https://github.com/plausible/analytics/blob/v3.2.1/lib/plausible/ingestion/persistor/embedded.ex) 先交给 [WriteBuffer](https://github.com/plausible/analytics/blob/v3.2.1/lib/plausible/ingestion/write_buffer.ex)，由缓冲批量调用 ClickHouse；该缓冲的代码是进程内状态。HTTP 能继续接收不能单独证明故障期间的全部数据已持久化，Evumi 的验收必须包含恢复后的逐站落库对账。


## 独立机器人队列

机器人诊断使用 `evumi-bots-v1` 团队队列和独立 `bot_events` 表。正常采集有待处理批次时，机器人 worker 延后处理；已排队的人类写入与报表也优先。每团队最多 8 批、每批 16 KiB、1 秒合批；全局 128 待处理批次和 Redis maxmemory 50% 为软准入阈值，不能当作严格内存预留。容量不足、Redis 故障或 App 在诊断入队前退出可能省略记录；不会因此拒绝正常事件。

机器人返回 202 + dropped 标记只表示不计入正常流量，不能用于正常事件的持久化对账。手动屏蔽、暂停采集、非法来源及垃圾来源不进入机器人队列。记录/查询限最近 30 天；实际旧记录在同团队下一次诊断写入时清理。

```sh
bun run scripts/ingest-queue.ts status --bots
bun run scripts/ingest-queue.ts status --bots --team=TEAM_ID
# 修复原因后，仅恢复指定团队的机器人队列
bun run scripts/ingest-queue.ts retry-failed --bots --team=TEAM_ID
```

查询入口为站点「更多 → 机器人流量」，按原有站点权限校验；支持日期、机器人/路径/事件搜索及每页 25 项。不影响人类访客、会话、目标及转化统计。
