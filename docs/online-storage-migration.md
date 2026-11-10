# 从本地单节点迁移到 S3 + Litestream

本流程迁移两类数据。app 的控制 SQLite 通过 Litestream 持续上传，目标 app 从已验证的副本恢复；Analytics 的团队 DuckDB 通过在线快照、增量日志和 `duckdb_object_storage` 扩展迁入 S3。Redis 保存事件队列与写入租约。

已有安装使用同一个 Redis、同一组登录与加密密钥、同一组团队和站点 ID。基线复制期间继续处理采集与查询。最后交接会短暂暂停源写入，请求在入口等待目标就绪后转发，仍受请求超时和容量上限约束。

## 判断当前状态

先查看 Berth 的服务配置及运行时模式，记录镜像摘要、卷、部署区域、启动命令、端口和健康检查。

```text
berth service get --org ORG_ID --service APP_SERVICE_ID
berth service get --org ORG_ID --service ANALYTICS_SERVICE_ID
berth database members --org ORG_ID --service REDIS_SERVICE_ID --env ENV_ID
berth storage get --org ORG_ID --project PROJECT_ID --env ENV_ID
berth variable list --org ORG_ID --env ENV_ID
```

只检查必要的非敏感运行时字段，例如 `EVUMI_HANDOFF`、`EVUMI_OWNERSHIP`、`DUCKDB_STORAGE` 和 `DUCKDB_WRITER`。变量列表只提供元数据，勿把完整容器环境写入日志或导出给第三方。

- 本地卷加 `handoff-v1` 的安装可按下面的在线流程迁移。
- 旧单进程安装若尚未启用 handoff，需要先升级到支持该协议的版本并完成单写入者交接准备。首次引入协议时，平台会先停止未经验证的旧写入者。这一步可能需要维护窗口，后续在线迁移的等待机制无法覆盖旧进程尚未具备的能力。
- 已经使用 `EVUMI_OWNERSHIP=redis` 的安装，先确认当前租约持有者和 S3 的 `control/CURRENT`。保留唯一权威写入者，按多节点故障恢复处理同步失败。不要拿旧本地缓存覆盖已提交的 S3 数据。
- 尚未同步到 S3、曾尝试同步但未切换的本地安装，使用新的空 bucket 或独占的新前缀重新准备。保留失败尝试的对象供核对。不要手工删除 `CURRENT`、重置 Redis 租约计数器或清空队列。

`control/CURRENT` 只证明某一代控制数据库能够恢复。完整迁移还需要最后同步、团队 DuckDB 一致性验证、receiver 退出和写入权交接。

## 版本与前置条件

本流程从 Evumi v0.2.30 开始提供。源、receiver 和目标使用同一正式版本。普通 app 使用基础镜像，S3 Analytics 与 receiver 使用同版本的 `-object-storage` 镜像。镜像必须包含匹配 CPU 架构与 DuckDB 版本的签名扩展。

使用 Berth v0.1.16 或更新版本的 panel 与 CLI，以支持 S3 绑定凭据参与部署校验及下面的服务间变量复制参数。agent 同时需要支持 `lease-v1` 和跨节点实例地址。先在测试环境验证同一版本组合。发布前的候选标签用于隔离验证。

```text
berth help variable
```

输出应包含 `variable copy` 的 `--from-service` 和 `--to-service`。该操作在服务器内重新加密选定变量，返回元数据。旧版 CLI/API 不支持这些参数时，先升级到包含此能力的正式版本。

迁移前完成以下检查。

1. Redis 主从复制正常，队列保留持久化。多节点模式使用至少三个成员和写入副本约束。三个成员放在同一节点时，共享该节点的故障边界。
2. S3 支持条件写入，应用绑定具有 bucket 的写权限。选择的 bucket、endpoint 和前缀相互匹配，并为控制数据与 DuckDB 分配独立前缀。
3. 保留源卷和可恢复备份，检查目标节点容量、架构与网络。目标必须能通过实例地址连接其他副本的实际服务端口。
4. 暂停导入创建、发布、撤销、修复及相关定时任务，等待正在执行的导入完成。仍有待处理或失败导入时，先处理其本地 spool，或通过已配置的 S3 import spool 路径迁移。团队 DuckDB 的迁移包含已经落库的导入历史。
5. 准备 GeoIP MMDB、保留静态资源等本地依赖。将所需文件放入目标镜像或在目标启动前完成校验和缓存准备。仅复制 `IP_GEOLOCATION_DB` 路径不会把文件搬到新节点。目标的 `/health/ready` 应维持原来的定位能力。
6. 在代表性数据和负载下演练，确认最后同步、指纹比较和目标恢复能在实际请求期限内完成。默认等待时间有界。复制大基线应在源继续服务时进行。

## 新部署直接使用 S3

全新安装可以直接创建 app、Analytics、Redis 和私有 bucket，并启用 Redis lease。app 仅在安装确实没有任何既有数据库时设置 `EVUMI_LEASE_BOOTSTRAP=1`。第一次控制数据库上传并可恢复后，将它改为 `0`。

app 和 Analytics 使用 `EVUMI_OWNERSHIP=redis`，Analytics 另外使用 `DUCKDB_STORAGE=s3` 与 `lease-v1`。app 的 SQLite 路径和 Analytics 的 owner/spill 目录位于各实例自己的可写临时空间。持久状态存放在 S3，实例通过 Redis 决定写入者。

Berth 为 Analytics 配置 `duckdb.storage=r2`。这里的 `r2` 配置类型接受兼容 S3 的 HTTPS endpoint。选择匹配的 bucket 与 endpoint 后，新的运行时解析流程使用该服务的可写 S3 绑定，填入 DuckDB 凭据并执行脱敏。构建阶段不会获得这些运行时凭据。显式配置的外部 S3 凭据仍可使用。

新安装无需设置 `EVUMI_CUTOVER_ID`。它用于已有数据迁移的目标准入控制。

## 准备 bucket、凭据和服务

以下命令中的大写 ID 和示例名称需要替换成自己的部署信息。迁移阶段的目标服务与 receiver 保持私有，不绑定生产域名。

创建新的私有状态 bucket，并分别绑定源、receiver 和目标服务。

```text
berth storage bucket-create --org ORG_ID --project PROJECT_ID --env ENV_ID --name evumi-state-migration
berth storage bind --org ORG_ID --project PROJECT_ID --env ENV_ID --service SOURCE_APP_ID --bucket BUCKET_ID --permission write
berth storage bind --org ORG_ID --project PROJECT_ID --env ENV_ID --service SOURCE_ANALYTICS_ID --bucket BUCKET_ID --permission write
```

创建目标服务后，用相同命令分别绑定目标 app、目标 Analytics 和 receiver。每个服务获得独立的作用域凭据。

通过服务器端复制保留源 app 的设置。明确列出需要的键，包含登录、OAuth/通知加密、源站网关和代理配置等。服务覆盖值优先于环境共享值。

```text
berth variable copy --org ORG_ID --env ENV_ID --from ENV_ID --from-service SOURCE_APP_ID --to-service TARGET_APP_ID --keys APP_URL,BETTER_AUTH_SECRET,INTERNAL_API_SECRET,TOKEN_ENCRYPTION_KEY,EVUMI_ORIGIN_SECRET,REDIS_URL,TRUST_PROXY,ALLOW_SIGNUP,EVUMI_HANDOFF_COMPATIBILITY
berth variable copy --org ORG_ID --env ENV_ID --from ENV_ID --from-service SOURCE_ANALYTICS_ID --to-service TARGET_ANALYTICS_ID --keys INTERNAL_API_SECRET,REDIS_URL,DUCKDB_MEMORY_LIMIT,DUCKDB_THREADS,EVUMI_HANDOFF_COMPATIBILITY
```

检查返回的 `missing` 列表。有些源站网关设置在标准安装中不存在，按源服务的实际配置处理。实例身份与 `BERTH_*` 绑定变量由平台生成，不能复制或伪造。

创建一个唯一的 `EVUMI_CUTOVER_ID`，以及与 `INTERNAL_API_SECRET` 不同、至少 32 个字符的 `EVUMI_MIGRATION_SECRET`。在受信任运维节点生成并保管迁移密钥，使用私有文件传给 CLI。

```text
berth variable set --org ORG_ID --env ENV_ID --service SOURCE_APP_ID --key EVUMI_MIGRATION_SECRET --value-file /private/operator/migration-secret
```

源 app、源 Analytics、receiver 和两个目标服务设置相同的 cutover ID。源 app、源 Analytics 与 receiver 都需要迁移密钥。使用服务间变量复制把已保存的 `EVUMI_MIGRATION_SECRET` 复制到另外两个服务，并将源 Analytics 的 `INTERNAL_API_SECRET` 复制到 receiver。不要把密钥直接放进命令参数、提交到仓库或写入日志。

### app 的存储配置

源和目标 app 都配置以下值，源暂时继续使用 handoff 和原 SQLite 卷。

```dotenv
EVUMI_S3_BUCKET=evumi-state-migration
EVUMI_S3_PREFIX=installation-migration
EVUMI_S3_ENDPOINT=s3.example.com
EVUMI_S3_REGION=us-east-1
EVUMI_S3_USE_SSL=true
EVUMI_CUTOVER_ID=unique-migration-id
```

选定 bucket 与 `BERTH_S3_BUCKET` 一致时，Evumi 使用匹配的绑定凭据。外部 S3 可显式提供 `EVUMI_S3_ACCESS_KEY_ID` 和 `EVUMI_S3_SECRET_ACCESS_KEY`。endpoint 不带 scheme 或路径。

目标 app 额外设置 `EVUMI_OWNERSHIP=redis`，保留源的鉴权配置、应用 URL 和兼容标识，使用自己的临时 SQLite 路径。已有数据迁移时保持 `EVUMI_LEASE_BOOTSTRAP=0`。启用 `instance_addressing`，使用蓝绿或滚动部署、至少 60 秒停止宽限期和就绪检查。

目标 app 的 `ANALYTICS_URL` 指向目标 Analytics 的服务内部地址，端口与该服务一致。下面的主机名需要替换成 Berth 为目标 Analytics 提供的实际内部主机名。

```dotenv
EVUMI_OWNERSHIP=redis
EVUMI_LEASE_BOOTSTRAP=0
SQLITE_PATH=/tmp/evumi-control/control.sqlite
ANALYTICS_URL=http://TARGET_ANALYTICS_INTERNAL_HOST:8788
```

若源使用 `scripts/berth-gateway.ts`，目标保留相同启动方式和服务端口。网关现在支持交接鉴权及三个采集配置接口的专用鉴权，并自动发布可跨节点访问的网关端口。

### Analytics 与 receiver

源 Analytics 保持原来的 `duckdb` 配置、卷和 `handoff-v1`，设置 `EVUMI_MIGRATION_MODE=source`，并配置相同的 `EVUMI_S3_*` 和 cutover ID。

receiver 使用新的空 owner 目录、同版本 object-storage 镜像、一个副本和 recreate 策略。它需要持久化自己的迁移标记以支持恢复。设置 `EVUMI_MIGRATION_MODE=receiver`、`EVUMI_HANDOFF=0`，保持 `EVUMI_OWNERSHIP` 与 `DUCKDB_WRITER` 未设置。它不会启动事件或导入消费者。

receiver 的 `DUCKDB_STORAGE=s3`、bucket、endpoint、region 与前缀必须和目标 Analytics 一致。Berth 会给目标 Analytics 的 `duckdb.r2.prefix` 自动追加 `/production`，所以 receiver 的 `DUCKDB_S3_PREFIX` 也必须使用这个最终值。预览环境使用各自的预览前缀。

目标 Analytics 的配置示例如下，镜像和区域按实际环境替换。

```json
{
  "source": {"type":"image","image":"ghcr.io/evumi/evumi:VERSION-object-storage"},
  "command": ["bun","--smol","run","apps/analytics/src/index.ts"],
  "port": 8788,
  "public": false,
  "replicas": 1,
  "strategy": "bluegreen",
  "stateful": false,
  "volumes": [],
  "volume_overlap": false,
  "instance_addressing": true,
  "stop_grace_seconds": 60,
  "health": {"path":"/_evumi/ready","start_timeout_seconds":600},
  "duckdb": {
    "mount_path":"/data/analytics",
    "storage":"r2",
    "writer":"lease-v1",
    "r2":{"bucket":"evumi-state-migration","endpoint":"s3.example.com","region":"us-east-1","prefix":"analytics-migration"}
  }
}
```

目标设置 `EVUMI_OWNERSHIP=redis`，清除 `EVUMI_MIGRATION_MODE`。receiver 对应的前缀为 `analytics-migration/production`。receiver 不设置 `duckdb` 附件，使用其显式 `DUCKDB_S3_*` 和匹配的绑定凭据。其 HTTP `/health` 需要内部鉴权，可以使用 TCP 健康检查，或在受控探针中提供鉴权。

目标在源提交准入之前会监听但保持未就绪。先完成基线，再启动目标，确保平台启动超时足以覆盖最后交接。需要提前连通时使用 Berth 的每实例地址；这些地址覆盖 starting 实例。确认目标静态依赖、S3 访问及部署配置后才能进入最终屏障。

## 执行在线迁移

在受信任运维节点运行与服务相同版本的脚本，通过 HTTPS 或本机隧道访问各运行时。对有多个源 app 实例的安装，`sourceApp` 必须指向当前持有本地 SQLite 的实例。其他本地实例会从共享所有权文件看到暂停和退休状态。

配置文件及 receipt 的权限为 `0600`。示例配置省略了凭据，脚本从执行环境的 `INTERNAL_API_SECRET` 和 `EVUMI_MIGRATION_SECRET` 继承。peer 也可在私有配置中提供各自的 `internalSecret`、`migrationSecret`。

```json
{
  "id":"unique-migration-id",
  "cutoffUtc":"2026-11-10T00:00:00Z",
  "sourceApp":{"url":"http://127.0.0.1:19787/"},
  "sourceAnalytics":{"url":"http://127.0.0.1:19788/"},
  "receiver":{"url":"http://127.0.0.1:19798/migration"},
  "targetApp":{"url":"http://127.0.0.1:19797/"},
  "targetAnalytics":{"url":"http://127.0.0.1:19808/"},
  "receiverContainer":"RECEIVER_CONTAINER_ID",
  "receiverDockerContext":"RECEIVER_NODE_CONTEXT"
}
```

可选的 `relay` 对象调整基线传输，例如 `"relay":{"chunkRows":4096,"requestTimeoutMs":120000}`。字段、默认值和范围见[原生迁移文档](native-online-migration.md#relay-settings)。不填时沿用原有行为。

`cutoffUtc` 选择本次迁移的固定 UTC 分区边界。它不承担复制游标的作用，跨午夜也保持原值。配置中的 ID 必须和服务的 `EVUMI_CUTOVER_ID` 一致。

准备阶段自动读取完整团队清单，复制基线、跟进增量，并准备控制 SQLite 的在线副本。

```text
env EVUMI_CUTOVER_CONFIG=/private/operator/config.json EVUMI_CUTOVER_RECEIPT=/private/operator/receipt.json bun scripts/storage-cutover.ts prepare
```

准备阶段可用相同配置和 ID 重试。保持 receipt，避免把不同快照或目的地混合。最后冻结前若新增团队，校验会恢复源 app 并要求重新 prepare。

确认目标已启动、所有必要依赖齐全后，推荐用一条命令连续完成最终验证、receiver 正常退出与提交，减少人工操作间隔。

在 receiver 所在节点或受信任的 Docker context 中查询它的容器 ID，只返回 ID。

```text
docker --context RECEIVER_NODE_CONTEXT ps --filter label=berth.service=RECEIVER_SERVICE_ID --format '{{.ID}}'
```

将 ID 填入配置的 `receiverContainer`。`receiverDockerContext` 是运维节点已配置好的 Docker context 名称，本机运行可省略。应用容器不需要 Docker socket。命令先检查目标容器确实具有本次 cutover ID 和 receiver 模式，然后进入屏障，核对数据，等待容器正常退出，再提交两个源。提交前失败会尝试恢复源服务；已经提交的源保持退休，重试继续向前完成。

```text
env EVUMI_CUTOVER_CONFIG=/private/operator/config.json EVUMI_CUTOVER_RECEIPT=/private/operator/receipt.json bun scripts/storage-cutover.ts cutover
```

### 分步操作与排障

也可以分步执行最终验证。这一步暂停源 app 与 Analytics 的写入，让入口请求等待，并比较全部团队的准确游标、表行数和原生指纹。

```text
env EVUMI_CUTOVER_CONFIG=/private/operator/config.json EVUMI_CUTOVER_RECEIPT=/private/operator/receipt.json bun scripts/storage-cutover.ts verify
```

验证成功后脚本保存 durable receipt，再以准确游标结束 receiver 的迁移。随后必须用部署系统停止 receiver，并等待进程正常退出、释放 DuckDB 对象存储写入者。不要仅因迁移状态为 `ended` 就认为进程已关闭数据库。准备好停止操作，在屏障期间及时完成；长时间人工等待会超过入口请求期限。

确认 receiver 已退出后提交交接。

```text
env EVUMI_CUTOVER_CONFIG=/private/operator/config.json EVUMI_CUTOVER_RECEIPT=/private/operator/receipt.json bun scripts/storage-cutover.ts commit --receiver-stopped
```

该确认表示运维方已核实 receiver 完全退出。命令会重新检查源是否仍在屏障内、团队清单与数据指纹是否变化，保存目标身份，然后依次提交 Analytics 与 app。源在磁盘上退休之后才发布 S3 准入。目标实际就绪前，源继续等待请求；目标就绪后转发，每个请求只发送一次。

## 超时与耗时日志

基线快照的过期规则：

- 连续 10 分钟没有新进展才过期。只要 relay 推进到新的分块位置就续期。重复请求同一位置不续期。
- 绝对上限 24 小时，进展不会延长它。
- 源 Analytics 可用 `EVUMI_MIGRATION_SNAPSHOT_IDLE_MS` 和 `EVUMI_MIGRATION_SNAPSHOT_MAX_MS` 调整，单位毫秒。
- 32 MiB 未确认日志和 128 MiB 剩余磁盘的限制不变。写入繁忙时，基线期间的全部写入都要放进这 32 MiB，它会先于时钟终止过慢的基线。

过期后 `status.reason` 会写明是无进展还是到达绝对上限。两种情况都需要新的迁移 ID 和空 receiver。

`storage-cutover.ts` 把各阶段耗时按 JSON 行写到 stderr，stdout 仍只有最后一行结果。日志只含行数、字节数和时长。

- `baseline_copied`：单个团队的基线。`sourceSeconds` 是读取加下载，`receiverSeconds` 是上传加导入，`bytes / seconds` 是实际吞吐。
- `prepared`：准备阶段总耗时，以及每种命令的调用次数、重试次数、耗时和收发字节。
- `app_paused` 起进入写入屏障。`team_verified` 给出每个团队的尾部追平和指纹比较耗时。`barrier_verified.secondsSincePause` 是到验证完成为止请求已等待的时间。
- `receiver_finalized`、`receiver_stopped`、`sources_committed` 是屏障内剩余步骤。目标启动耗时看目标自己的日志。

源 Analytics 的日志以 `Evumi migration` 开头，记录基线开始、封存、过期和失效。同卷交接的日志以 `Evumi handoff` 开头，`drainMs + closeMs + openMs` 就是请求等待的时间。字段说明见[原生迁移文档](native-online-migration.md#reading-the-timing-logs)。

## 在 Berth 上完成生产路由切换

迁移期间源 app 的公开地址继续通过退休实例转发。目标 Analytics 可以作为新的正式 Analytics 服务保留，原 Analytics 服务用于迁移核对和备份保留。

若要保留原 app 的服务 ID、域名和平台集成，在原 app 上使用已经验证的目标配置进行一次正常蓝绿部署。设置 `EVUMI_OWNERSHIP=redis`，把 `ANALYTICS_URL` 指向目标 Analytics 的内部地址，保持原登录、加密、源站网关、S3 bucket/prefix 和兼容标识。

`app-final.json` 仅包含需要变更的字段，示例如下。区域与镜像摘要使用已验证的实际值，原端口、命令、健康检查、域名和副本数通过 API 的合并更新保留。先完成 GeoIP 等本地依赖的目标化，再移除旧状态卷。

```json
{
  "source":{"type":"image","image":"VERIFIED_APP_IMAGE_DIGEST"},
  "volumes":[],
  "stateful":false,
  "volume_overlap":false,
  "instance_addressing":true,
  "strategy":"bluegreen",
  "deployment_regions":["hk"]
}
```

```text
berth service update --org ORG_ID --service SOURCE_APP_ID --data-file /private/operator/app-final.json
berth deploy --org ORG_ID --service SOURCE_APP_ID --env ENV_ID --wait
```

新实例加入已有 S3/Redis 租约，旧入口在新实例健康后排空。确认原 app 服务的新实例已经正常采集和查询，再通过正常服务删除流程移除临时 target app，让写入租约交给保留的正式实例。该停止需要足够宽限期完成最后一次 Litestream 同步。

移除原 Analytics 服务前先保存源卷备份。Berth 的服务删除会清理该服务的卷，不能把删除服务当成只停止容器。生产域名无需通过删除再创建来搬移。

## 切换后检查

确认当前写入者在目标区域，app 与 Analytics 均 ready，S3 正常，Redis 复制和队列消费正常。核对以下项目后再切生产路由和清理临时服务。

- 已有账户登录、会话和加密配置可以继续使用。
- 原团队和站点 ID、报表范围、历史数据与保存的指纹一致。
- 切换期间被接收的事件最终入库，重复请求按原事件身份去重，队列没有遗留阻塞。
- GeoIP 仍为 configured，页面及静态资源正常，导入功能按预定计划恢复。
- 停止或重启退休源不会重新打开本地数据库。新增副本能通过网关获取采集配置，并与当前写入者正常通信。

保留源数据卷和迁移 receipt。清理 source/receiver 的迁移模式、过期私有隧道和临时操作凭据。目标可以在正常滚动部署中去掉 `EVUMI_CUTOVER_ID`，继续使用 S3 与 Redis lease。源本地数据在目标产生新写入后已经过时，恢复必须以新的权威状态为准。

## 中断与恢复

```text
env EVUMI_CUTOVER_CONFIG=/private/operator/config.json EVUMI_CUTOVER_RECEIPT=/private/operator/receipt.json bun scripts/storage-cutover.ts status
```

准备失败时，源继续服务。使用同一 ID 重试已经完成基线的传输。源在未完成基线时重启会使该 MVCC 快照失效，需要新的 ID 和新的空 receiver。

两个源都尚未 committed 时，可以执行 `resume` 恢复源服务。恢复后重新执行 `prepare`，再进入屏障。若已经生成最终验证 receipt，或 receiver 已经 ended，使用下面的 `abandon` 结束源的旧迁移捕获，再使用新的迁移 ID、receipt 路径与空 receiver。旧 receipt 保留供排查，并标记为已放弃，后续提交会拒绝它。

```text
env EVUMI_CUTOVER_CONFIG=/private/operator/config.json EVUMI_CUTOVER_RECEIPT=/private/operator/receipt.json bun scripts/storage-cutover.ts resume
```

放弃已有 receipt 的尝试时运行下面的命令。它先确认两个源均未提交并恢复源服务，再结束 receipt 中各团队的源端增量捕获。命令可重试，目标与 receiver 的旧数据保留供核对。已提交的源会拒绝这项操作。

```text
env EVUMI_CUTOVER_CONFIG=/private/operator/config.json EVUMI_CUTOVER_RECEIPT=/private/operator/receipt.json bun scripts/storage-cutover.ts abandon
```

准备阶段在写出 receipt 之前失败时，先用同一配置重试 `prepare`。若源的 MVCC 快照已失效，通过原生迁移接口，对已经开始捕获的团队发送 `end`，再使用新 ID。请求仍使用原迁移配置中的两种鉴权，格式为 `{"action":"end","teamId":"TEAM_ID","migrationId":"OLD_MIGRATION_ID"}`，接口详见[原生迁移文档](native-online-migration.md)。

源进程在 paused 状态崩溃后会保持隔离，需先核实所有源写入者已退出，再按保留的本地数据和状态记录恢复，禁止自动删除所有权文件。

任一源已经 committed 后，只能继续完成迁移。提交响应丢失时，使用相同 receipt 和目标身份重试 commit。S3 发布失败会保留退休状态；修复连接后重试。最终 Litestream 同步失败会阻止提交，不能把失败的同步当作正常完成。

目标恢复失败时保留新的 S3 数据、Redis 状态和 receipt，修复该目标的配置或依赖。不要重置租约计数器，也不要把流量切回过时的本地写入者。新写入已经发生后若确需反向迁移，应从当前权威数据库启动新的迁移。

## 验证范围

`bun scripts/e2e-online-cutover/run.ts` 使用隔离的真实 VaultS3、Redis、SQLite、DuckDB、网关和多个 app 实例，运行同一组 prepare/verify/commit 实现。它检查持续采集、最终指纹、最后一次控制写入、第二副本采集、一次性准入和退休源重启。该小数据演练不能代替生产规模的恢复时间测量。
