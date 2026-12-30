# 单写入者：关机、重启恢复与离线处置

适用于 `EVUMI_HANDOFF=1`。app 与 analytics 各有一份所有权记录，流程相同：

| 服务 | 所有权目录 | 数据卷 |
| --- | --- | --- |
| app | `/data/control/.app-ownership` | 控制库 SQLite |
| analytics | `/data/analytics/.analytics-ownership` | DuckDB |

`ownership.json` 保存 `generation`、`phase` 和 owner。每次修改都先用 `mkdir mutation.lock` 互斥，比较旧值，写临时文件并 fsync，rename，再 fsync 目录。任何情况下都不按时间抢占。

## 1. 2026-12-30 事故的根因

两个独立缺陷叠加：

1. **关机等待没有上限。** Redis 或 DNS 先于应用消失时，BullMQ `worker.close()` 会等阻塞连接的 `end` 事件；连接处于重连状态时，ioredis `disconnect()` 只清掉重连定时器，该事件永远不会出现。连接仍在但对端无响应时，卡在 `quit()` 和未返回的命令上。数据库排在队列之后关闭，所以既没有关库，也没有写入 `vacant`。10 秒后容器被强杀，记录停在 `draining`，退出码 137。
2. **身份存放在会丢失的位置。** 重启恢复依赖 `~/.evumi-owners` 中的私有身份。runsc 默认使用 `--overlay2=root:self`，根文件系统的写入保存在沙箱自己的覆盖层里，沙箱结束即丢弃（见 [gVisor 文档](https://gvisor.dev/docs/user_guide/filesystem/)）。同一容器再次启动后得到新 UUID，与记录不符，只能等满 60 秒后退出。

拒绝接管本身是正确行为：仅凭共享卷里的记录，新进程无法证明旧写入者已经消失。

另有两条路径也会让记录停在已消失的进程上，已一并修复：
- 激活失败（例如启动时 Redis 未就绪）时，所有权会交还给记录里早已退役的旧版本。
- 被暂停的旧实例恢复运行后，可能把所有权交给已经死亡的候选。

## 2. 关机顺序

`EVUMI_SHUTDOWN_GRACE_MS`（默认 8000，范围 1000–600000）应略小于平台的强杀时限。Docker 默认时限为 10 秒；`compose.yml` 的时限是 60 秒，因此设为 50000。

| 顺序 | 动作 | 上限 |
| --- | --- | --- |
| 1 | 等待进行中的准入或交接结束，确认上一版本能否接手 | 交接自身的时限 |
| 2 | 写入 `draining`，等待进行中的请求 | 宽限期的 40% |
| 3 | 关闭队列、调度器和其他网络客户端；到时放弃并断开连接 | 宽限期的 60% |
| 4 | 关闭 SQLite 或 DuckDB | **无上限**，超过宽限期只记录日志 |
| 5 | 写入 `vacant`，或交还给仍在待命的上一版本 | — |
| 6 | 停止 HTTP 并退出 | 宽限期的 90% |

数据保证：
- 第 4 步失败时写入 `fenced`，绝不写 `vacant`。
- `/api/event` 只在 BullMQ 接受后返回 202；放弃连接时，未完成的入队会以错误返回。
- analytics 先提交 DuckDB 事务再确认队列。放弃连接后，未确认的批次由 BullMQ 重新投递，并按批次 ID 去重。重投要等任务锁过期和停滞检查，通常需要约 1 分钟。
- 通知投递若在发送后、记录前中断，可能重复发送，与强杀时相同。

## 3. 重启后的身份恢复

进程满足以下全部条件时，才会认领自己重启前的记录：

1. 它是容器主进程（PID 1，或 `docker-init`/`tini` 的直接子进程），因此前一个进程不可能仍在运行。
2. 从**容器私有**存储读回的随机身份与记录中的 owner 一致。身份同时绑定主机名、数据目录和平台实例 ID。
3. 记录为 `opening`、`active` 或 `draining`，且兼容标识一致。`fenced`、`paused`、`retired` 与存储迁移状态一律拒绝。
4. 向记录中的地址查询时，没有另一个进程以同一身份应答。
5. 通过正常的锁与 CAS 写入下一代。

私有存储有两种：

- **平台目录（runsc 必需）**：见下节。
- **容器可写层 `~/.evumi-owners`（默认，无平台依赖）**：普通 Docker（runc）重启同一容器时保留，行为与以前相同。

### 平台接口（Berth）

| 项目 | 约定 |
| --- | --- |
| `BERTH_INSTANCE_STATE_DIR` | 容器内的绝对路径，建议 `/var/lib/evumi-instance`（镜像已创建，属主 `bun`，uid 1000） |
| `BERTH_INSTANCE_ID` | 8–128 个字符，每个容器唯一，永不复用；不能是服务名 |
| 生命周期 | 创建容器时新建；同一容器重启和宿主机重启后保留；容器删除时一并删除 |
| 独占 | 只挂载到这一个容器。替换、蓝绿、扩容的新容器必须拿到新的空目录和新 ID |
| 存储 | 宿主机持久磁盘，不能是 tmpfs；读写挂载；目录权限 `0700`，uid 1000 可写 |
| runsc | 保持 `root:self` 或 `none`。不能使用 `--overlay2=all:*`，否则挂载点的写入同样会丢失 |

Evumi 只在其中写入 `evumi-owners/`，内容是随机 UUID，不含凭据或租户信息。平台不需要读写所有权记录，也不需要新增其他权限。目录与数据卷重叠、为符号链接、全局可写，或缺少实例 ID 时，进程拒绝启动。

非 Berth 环境可使用同义变量 `EVUMI_INSTANCE_STATE_DIR` 和 `EVUMI_INSTANCE_ID`，例如为每个容器单独建一个 Docker 卷。不要复用卷，也不要用 `--volumes-from`。

**兼容性**：两边可以按任意顺序上线。旧 Evumi 忽略这些变量；新 Evumi 没有它们时沿用可写层。容器的环境变量和挂载在创建时固定，所以要重新部署一次才会生效。

另一选择是让 runsc 使用 `--overlay2=none`，这样可写层会保留。但它对该运行时下的所有容器生效，并有性能代价。

## 4. 诊断日志

日志以 `Evumi handoff` 开头，不含地址、完整 owner ID、凭据或租户信息；`owner=` 是 ID 的 8 位哈希。未能取得所有权时，5 秒后和最终失败时各输出一次。

| `reason` | 含义 | 处理 |
| --- | --- | --- |
| `identity-missing` | 没有读到以前的身份，记录属于无应答的 owner | 根文件系统被重建，或这是新容器。确认旧实例；必要时离线恢复 |
| `identity-mismatch` | 有身份，但不是记录中的 owner | 检查实例目录是否被复用；旧实例可能仍存在 |
| `identity-duplicated` | 另一个运行中的进程使用同一身份 | 实例目录被共享，立即修正挂载 |
| `not-a-container-main-process` | 当前进程不是 PID 1 | 检查启动命令是否被 shell 包裹 |
| `transition-stuck` | owner 有应答但交接未完成 | 查看该实例的日志 |
| `record-locked` | `mutation.lock` 被占用或在崩溃后遗留 | 离线恢复 |
| `record-invalid` | 记录无法解析 | 从备份恢复该文件 |
| `incompatible-owner` | 兼容标识不同 | 先停止旧版本 |
| `fenced` | 数据库关闭未得到确认 | 核查后离线恢复 |
| `paused` / `retired` | 存储迁移持有该记录 | 按迁移流程处理 |
| `storage-open-failed` / `queue-open-failed` | 数据库或队列打开失败 | 修复依赖后重启，记录不会卡住 |
| `drain-timeout` / `queue-close-timeout` | 请求或队列未按时结束，已放弃 | 检查 Redis 与网络 |
| `shutdown-timeout` | 超过宽限期，`stage=` 为所处阶段 | 若为 `close`，增大平台时限和宽限期 |

## 5. 离线恢复

只在自动恢复被拒绝、且能确认旧写入者全部停止时使用。工具不会被任何服务自动调用。

1. **隔离**：停止该卷上的全部 app 和 analytics 容器，关闭自动重启与自动部署。逐个节点确认没有容器或进程挂载该卷。网络不可达的节点不算已停止，必须关机或隔离存储。
2. 用同版本镜像启动一次性容器，只挂载目标数据卷和一个独立的备份位置，以容器用户身份运行：

   ```sh
   bun run scripts/ownership.ts inspect --directory /data/control/.app-ownership
   ```

3. **备份**：复制整个卷（含 WAL 和 SHM），逐文件校验 SHA-256。`--backup` 必须是不存在的新目录。

   ```sh
   bun run scripts/ownership.ts backup --directory /data/control/.app-ownership --backup /backup/app-1
   ```

4. **检查**：填入第 2 步看到的值。不带 `--apply` 时不做任何修改。

   ```sh
   bun run scripts/ownership.ts recover --directory /data/control/.app-ownership --backup /backup/app-1 --expect-generation 251 --expect-phase draining --expect-owner OWNER_ID --writers-stopped
   ```

5. 确认输出后，加上 `--apply` 再执行一次。
6. 对 analytics 重复以上步骤，目录为 `/data/analytics/.analytics-ownership`。
7. 先启动 analytics，再启动 app。检查 `/_evumi/ready`、报表，以及一条新事件从 202 到可查询。

工具在以下情况拒绝执行：预期值不符、旧地址仍有应答、备份损坏或属于另一条记录、数据卷在备份后有变化、存在迁移状态。通过后在原互斥协议下写入下一代 `vacant`，不重置 generation，并把意图与结果追加到所有权目录的 `recovery-audit.jsonl`。

- 有遗留锁时，`inspect` 会给出 `staleLock`，用 `--stale-lock TOKEN` 传入。工具在持有该锁的状态下完成写入后才释放，期间没有无锁窗口。
- `fenced` 需要额外的 `--allow-fenced`。先确认数据库能正常打开。
- `DUCKDB_STORAGE=s3` 时备份只包含本地目录，对象存储需另行快照。

**撤销**：服务尚未启动时，可停止操作并用备份整体还原数据卷。服务启动并接受写入后不要还原，否则会丢失新数据。

## 6. 从 v0.4.9 升级与回滚

记录格式和协议版本未变，数据卷无需迁移。

1. 确认当前两份记录都是 `active`。若停在其他阶段，先完成第 5 节。
2. 平台时限不是 10 秒时，设置 `EVUMI_SHUTDOWN_GRACE_MS`。
3. 先部署 analytics，再部署 app，走正常交接。旧版本的关机仍无上限，此时应保证 Redis 可用。
4. Berth 支持实例目录后，重新部署一次使挂载生效。启动后可在日志中看到 `identityStore=platform`（仅恢复或诊断时输出）。

没有实例目录的 runsc 环境，升级后正常停机（包括 Redis 先断开）会释放所有权。SIGKILL、断电或内核崩溃后仍会拒绝接管，需要离线恢复。

**回滚**：直接部署 v0.4.9 镜像并正常交接，无需改动数据。回滚后会失去有界关机和平台身份。

## 7. 验证

```sh
bun test packages/shared packages/queue/src/abort.test.ts
bun test tests/integration/single-writer.test.ts
python3 tests/integration/restart-owner.py
python3 tests/integration/single-writer-containers.py --image evumi:local --runtime runc
python3 tests/integration/single-writer-containers.py --image evumi:local --runtime runsc
```

前两条使用真实 app 和 analytics 进程与独立 Redis，但 PID 1 和根文件系统重建是**模拟**的。后三条需要 Docker，使用真实容器；最后一条需要已安装 runsc。容器脚本先实测可写层是否在重启后保留，再据此检查恢复行为。
