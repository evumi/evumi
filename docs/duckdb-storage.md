# DuckDB 写入与 S3 / R2 存储

Evumi 默认使用本地持久卷，每个团队一个独立 DuckDB 数据库。S3 / R2 可通过 `duckdb_object_storage` 扩展存放可写的逻辑数据库及其 WAL；这不是普通 `httpfs` 对远程 `.duckdb` 文件的只读访问，也不是把正在写入的文件反复上传。

## 写入边界

```mermaid
flowchart LR
  SDK[Tracker / Plausible JS] --> API[Elysia 校验与访客识别]
  API --> QA[团队 A 持久队列 / FIFO]
  API --> QB[团队 B 持久队列 / FIFO]
  API -.已知机器人.-> BQ[独立团队诊断队列\n小容量 / 低优先级]
  QA --> W[有界 worker 轮转]
  QB --> W
  W --> TX[唯一 analytics owner\n批量去重与会话合并\n事务提交]
  TX --> A[团队 A 逻辑库]
  TX --> B[团队 B 逻辑库]
  A --> L[默认本地持久卷]
  B --> L
  A -.可选 objfs.-> S[S3 / R2 对象存储]
  B -.可选 objfs.-> S
  TX --> ACK[COMMIT 后推进队列]
  BQ -.正常工作空闲时.-> BT[同一 owner 批量写 bot_events]
  BT --> BR[更多 → 机器人流量\n日期 / 搜索 / 分页]
```

- 每个团队独立容量、重试、消费暂停与 FIFO 账本。默认一个分区；`INGEST_TEAM_PARTITIONS=1..16` 决定新团队的分区数，首次分配后持久化，修改环境变量不会重排已有团队。站点 ID 稳定映射到一个分区，避免同站会话跨队列乱序。已有团队在线重分片尚未提供。
- `INGEST_ACTIVE_WORKERS` 限制同时存活的消费者数，默认 4，1c1g 配置为 2；繁忙团队轮转。worker 不持有独立 DuckDB 实例。队列隔离不代表 CPU 或报表资源完全隔离。
- 正常接收端最多等待 100ms 合并微批，达到 64 事件或 64KB 边界则分批；不带 dropped 标记的 HTTP 202 只在 Redis job 与顺序账本持久入队后返回。不是提交到 DuckDB 后才返回 HTTP。机器人是单独的尽力诊断通道，具体边界见 [独立机器人队列](ingest-recovery.md#独立机器人队列)。
- 落库按批次查事件 ID、查候选会话，在内存中计算这批会话变化，再用 `INSERT ... SELECT` 批量写会话及事件。事件、会话和批次标记同事务提交。失败全回滚，队列不确认。临时故障自动退避，入口在队列容量允许时继续接收。相同事件内容但不同 receipt ID 保留。
- 收据 ID 与本批访客别名使用有界参数化 IN 查询；会话匹配采用单列 ART 索引。移除不能用于索引扫描的旧组合索引，保留必要主键约束，减少持续写入的维护开销。依据 [DuckDB 索引说明](https://duckdb.org/docs/current/guides/performance/indexing)，组合 ART 不能作为索引扫描，索引也会占用内存，不能照搬事务数据库的索引策略。
- 一个 analytics 进程、一个 DuckDB 实例、共享内存上限、有限数量已挂载团队库。Compose 的 DuckDB 缓冲预算为 128MB，分析容器为 512MiB；`memory_limit` 不是进程内存总上限。冷库按 LRU 卸载，再次挂载复用已完成的迁移。数据库调用串行执行，不能盲目横向扩容 analytics。
- 当前数据库隔离粒度是团队，站点通过 `site_id` 隔离。按站点建库在物理上可行，但不是本版已实现配置；需要迁移导入、查询、队列路由和备份边界，不能直接改文件名。

## 可选对象存储

此适配是实验性功能。已用当前 DuckDB 1.5.6 的签名扩展验证本地对象后端的团队隔离、卸载/重挂、重启读写、幂等重放，以及强杀后已确认批次不丢、换节点只凭对象根读取、两个写入者共用对象根时已确认批次不丢不重。多副本 analytics 依赖此模式加 Redis 租约，见 [多节点部署](multi-node.md#analytics)。尚未验收真实 R2 的断网、凭证过期、进程强杀、备份还原与 1GiB 压力表现。本地存储压测结果不能外推为 R2 容量。

基础镜像不联网自动下载扩展。构建当前代码后，显式生成包含签名扩展的可选镜像：

```sh
docker build -t evumi:local .
docker build -f Dockerfile.object-storage -t evumi:object-storage .
```

每个 release 也会发布预装扩展的 `ghcr.io/evumi/evumi:<version>-object-storage`（amd64 与 arm64），可直接作为 analytics 的 image。

使用 Compose override 将 analytics 的 image 指向 `evumi:object-storage`，并以 `--no-build` 启动。扩展与 DuckDB 版本、CPU 架构严格匹配；运行时只 LOAD 已安装扩展。构建下载不可用时应修复连接，不关闭签名验证。

```dotenv
DUCKDB_STORAGE=s3
DUCKDB_S3_BUCKET=evumi-data
DUCKDB_S3_PREFIX=evumi-instance-one
DUCKDB_S3_ENDPOINT=ACCOUNT_ID.r2.cloudflarestorage.com
DUCKDB_S3_REGION=auto
DUCKDB_S3_ACCESS_KEY_ID=replace-me
DUCKDB_S3_SECRET_ACCESS_KEY=replace-me
DUCKDB_OBJECT_CACHE_BYTES=33554432
DUCKDB_OBJECT_METADATA_CACHE_BYTES=8388608
```

AWS S3 使用实际 region；endpoint 可省略。自建 S3 兼容服务可设置 hostname:port；仅本地测试可配置 `DUCKDB_S3_USE_SSL=false`。临时 AWS 凭证另设 `DUCKDB_S3_SESSION_TOKEN`。

配置中的 prefix 是本部署独占的 SlateDB 对象前缀；`duckdb_objfs://teams/t_<hash>.duckdb` 是团队的逻辑文件名，实际对象由 SlateDB 管理，不是每团队一个可下载的普通 S3 对象。不能手工移动或删除内部对象。

凭证仅给 analytics，使用内存 DuckDB Secret，不写持久 secret 文件。部署者必须保证同一 bucket/prefix 只有一个写入 owner。扩展的 fencing 是防损坏后备机制，第二个写者会抢占并导致旧写者随后出错，不能当成自动扩容或正常 HA。

仍需要本地持久目录存放 owner 配置与写锁，以及有界 spill 临时磁盘。数据缓存 32MiB + 元数据缓存 8MiB 独立于 DuckDB `memory_limit`，并非进程 RSS 上限；还存在运行时、SlateDB memtable、HTTP 和查询分配。无凭证、扩展加载失败或后端配置错误时启动失败，不切回本地空库。owner 持久记录存储目标；已有本地团队文件或目标变更会拒绝直接切换。已有本地安装使用[在线存储迁移流程](online-storage-migration.md)复制基线和增量、核对指纹并交接写入权。

## 待跟进：会话 rollup 构建内存不足

2026-12-30 生产恢复后，单独观察到一次 session rollup 构建因 DuckDB 内存不足失败，报表回退到原始查询。结果仍然正确，只是更慢。会话数不超过 25 万的本地团队在请求内同步构建；失败后该团队 5 分钟内不再重试，期间一直使用原始查询。日志为 `Session rollup build fell back to raw query for ...`。

这与当天 [Docker 强杀和所有权恢复](single-writer-recovery.md)的事故无关：它发生在恢复之后，不影响写入与所有权。尚未复现，也未修改。后续应记录当时的 `DUCKDB_MEMORY_LIMIT`、团队会话数和可用临时磁盘，再决定调整上限还是分块构建。

## 验证命令

```sh
EVUMI_QUEUE_TEST_REDIS=redis://127.0.0.1:PORT/0 bun test packages/queue/src/order.test.ts packages/queue/src/teams.test.ts
DUCKDB_EXTENSION_DIRECTORY=./data/extensions bun run scripts/install-object-storage.ts
EVUMI_OBJFS_EXTENSIONS=./data/extensions bun test packages/analytics/src/object-storage.test.ts
```

使用专用 Redis；不执行 FLUSHDB。队列升级和人工恢复见 [ingest-recovery.md](ingest-recovery.md)。

参考：[原始文章](https://dentiny.github.io/posts/duckdb-on-object-storage/)、[扩展源码与缓存/单写者说明](https://github.com/dentiny/duckdb-object-storage)、[DuckDB 插入建议](https://duckdb.org/docs/stable/data/insert)。
