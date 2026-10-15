# 采集顺序与故障恢复

2026-10-15：修复 BullMQ 延迟重试可能被后续批次超越的问题。分析进程仍是唯一 DuckDB owner；不允许通过增加 worker 副本绕过该约束。

## 提交协议

1. App 在有界微批中生成稳定批次 ID。BullMQ job 与 FIFO 顺序记录在同一个 Redis `MULTI/EXEC` 中写入，成功后才返回 202。
2. `WATCH` 顺序列表和队列元数据，原子检查最多 2000 个未提交批次。并发入队或消费改变状态时重试，竞争持续则返回 503，不越过容量边界。
3. Worker 只能消费顺序列表的队首。BullMQ 先调度到后续批次时，将其延后，不消耗数据写入的重试次数。
4. DuckDB 同事务写事件、会话和批次幂等标记，提交成功后才推进 Redis 队首，并在原 job 上记录提交标记。
5. 随后 BullMQ 完成 job。提交标记随该 job 的完成保留策略清理；未提交队首和失败 job 不自动过期。

批次入队顺序是此协议的顺序边界；批次内仍按接收时间及稳定序号处理。单 App 的微批发送串行化。跨独立 App 的客户端到达时间不存在统一时钟，本协议不宣称还原客户端实际发生顺序。Redis 与 DuckDB 必须按一致边界备份恢复。

| 故障点 | 恢复方式 |
|---|---|
| 入队事务前 | 不返回成功；客户端可重试 |
| 入队成功但 HTTP 回包丢失 | 服务端没有来自旧版 tracker 的稳定重发 ID，不能把内容相同的再次请求静默去重 |
| 写入前或事务中崩溃 | 原队首继续阻挡后续批次；BullMQ stalled 恢复后重放 |
| DuckDB 提交后、Redis 标记前崩溃 | 重放原批次，DuckDB 幂等判断不再追加；再推进队首 |
| Redis 标记后、BullMQ 完成前崩溃 | 重放时识别已提交标记，不重复写入 |
| 连续失败 / stalled 超限 | 保留批次，暂停整个采集队列；接收端就绪检查及新入队返回失败 |
| 缺失顺序记录或 job | 停止处理，需要恢复数据；不会凭时间戳猜测顺序或跳过 |

持久化保证取决于 Redis 配置。Compose 已改为 AOF appendfsync always + noeviction，避免默认 everysec 的约一秒落盘窗口；外接 Redis 必须单独核实持久化配置。此协议不替代磁盘可靠性与备份。Redis/磁盘满及 24 小时压力验收尚未完成。一个失败团队会阻挡全局写入，这是当前单写入者方案为了保序而采用的取舍，队列达到容量后明确拒绝新事件。

## 运维命令

在具有同一 `REDIS_URL` 的 App 容器或宿主环境运行，不输出事件内容或用户凭证：

```sh
bun run scripts/ingest-queue.ts status
```

输出等待、活动、延迟、失败数，未提交批次数、队首状态和暂停状态。先修复磁盘/数据库/代码问题，再执行：

```sh
bun run scripts/ingest-queue.ts retry-failed
```

该命令保持暂停，按每批最多 50 个 job 重置失败重试次数，最后恢复队列。实际写入次序仍受队首约束；缺失 job 或没有顺序记录的旧 job 会拒绝恢复。不要手动删除队首、清空队列或设置 `removeOnFail` 来恢复绿灯。

## 从旧开发版升级

旧版没有顺序账本，不能滚动混跑新旧采集代码。先构建新镜像，停止旧 App 接收，让旧 analytics 排空等待/活动/延迟/失败批次，再同时切换 App 与 analytics。不要清空 Redis。若存在失败批次，先使用旧版本修复并排空；无法排空时保留原环境与数据，不强行升级。

本地演示实例升级前已停止 App，并检查 wait/active/delayed/failed/paused 全为 0 后切换。未来正式迁移仍需独立放行。

## 验证

`packages/queue/src/order.test.ts` 使用独立 Redis 容器和临时 DuckDB 目录；每次随机队列命名，无 FLUSHDB/FLUSHALL。

```sh
EVUMI_QUEUE_TEST_REDIS=redis://127.0.0.1:PORT/0 bun test packages/queue/src/order.test.ts
```

8 项测试、46 次断言通过：延迟失败重试、提交后丢失确认、提交前/后 SIGKILL、Redis 标记后未完成 BullMQ job、耗尽重试与重启/人工恢复、旧版 job 拒绝处理、并发生产者容量限制。真实 DuckDB 验证 3 个页面归属同一会话，入口/出口正确，严格三步漏斗为 `[1,1,1]`；合法重复点击保留。

这不是 Redis 主机断电、磁盘满、完整备份还原或长时间压力测试的证据。

参考：[BullMQ retries](https://docs.bullmq.io/guide/retrying-failing-jobs)。实现使用固定的 BullMQ 6.3.15 Redis transaction API，升级依赖必须重跑故障测试。
