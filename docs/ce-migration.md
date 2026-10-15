# Plausible CE 冻结快照迁移包

更新：2026-10-15。固定源端适配器为 **Plausible CE v3.2.1**。

**源端导出、受控目录上传、BullMQ 编排、单写者 DuckDB 暂存/会话对账，以及原始事件和旧历史的原子发布/撤销已接通。** 站点设置「历史导入」有独立的 CE 原始迁移区，不能把 CE 目录当作 CSV ZIP 上传。基础配置的预览、选择应用与撤销已实现；完整配置映射、真实源完整对账和大规模故障验收仍待完成，不代表生产迁移已验收。标准汇总 CSV 入口见 [历史导入](plausible-imports.md)。

## 使用方式

需要 Bun 1.3.14。迁移 CLI 在宿主机运行，通过 PostgreSQL 和 ClickHouse HTTP 读取源副本，不打开任何 Evumi DuckDB 文件。

1. 为 CE 的 PostgreSQL 和 ClickHouse 准备同一停写切点的备份，在独立环境恢复成冻结副本。先完成 CE 采集/导入任务的排空；不能把两个不同时间的在线数据库当成一致快照。副本上避免后台合并、复制和 mutation 改动源分区。导出工具不会替你修改或停止源数据库。
2. 配置仅有 SELECT 权限的源账户。PostgreSQL 需要 public schema 的 USAGE 和本适配器配置表的 SELECT；ClickHouse 需要十二张数据表及 system.tables、system.columns、system.parts 的 SELECT。没有 INSERT/DDL 权限也可以运行，已用实际数据库验证。查询使用只读设置和有界参数；若源账户的 settings constraints 不允许这些参数，需要由源管理员设置兼容的只读 profile，不能因此改用可写管理员账号。
3. 在权限为 600 的环境文件保存以下变量，不把密码放到命令行参数中。这个环境文件只用于迁移 CLI，不需要写进 Evumi Compose。

```dotenv
CE_POSTGRES_URL=your-readonly-postgresql-connection-url
CE_CLICKHOUSE_URL=http://snapshot-host:8123
CE_CLICKHOUSE_DATABASE=plausible_events_db
CE_CLICKHOUSE_USER=readonly
CE_CLICKHOUSE_PASSWORD=replace-with-readonly-password
```

```sh
bun --env-file=ce-migration.env run ce:migrate export \
  --output ./private-export/plausible-20261015 \
  --snapshot plausible-backup-20261015 \
  --sites 1,2 \
  --version v3.2.1 \
  --frozen-snapshot

# 独立于源数据库，逐文件重读并核对包
bun run ce:migrate verify --input ./private-export/plausible-20261015
```

`--sites` 是源 CE 的数值站点 ID，最多 100 个，不是域名。`--snapshot` 由操作者指定，应与实际冻结备份对应；相同快照续跑必须使用同一个 ID。工具通过表结构、活动数据分片校验值和配置内容检查源是否发生变化，不能单靠这个 ID 证明两库切点一致。

连接失败或查询失败只返回错误分类、HTTP 状态/ClickHouse 错误码，不输出数据库错误原文、密码或原始记录。

## 导出内容和语义

- `events_v2`：保留原始站点/访客/会话 ID、页面/事件、属性数组、来源/UTM、地域、浏览器/系统版本、收入和 engagement 等实际存在的已识别字段。没有新增虚构事件或“补出来”的用户轨迹。
- `sessions_v2`：源引擎必须是 CE 的 `VersionedCollapsingMergeTree(sign, events)` 或对应复制引擎。通过 `FINAL` 合并旧正记录及负抵消记录，禁止提前筛 `sign=1`。ClickHouse 会把版本列追加到实际排序键，适配器检查这一点。未抵消的负版本、同一主键存在多个正版本、负计数或异常日期会拒绝。
- 十类 `imported_*`：保留每行 `import_id`、日期、维度与准确累计值，包括 CE 曾从其他工具导入的历史。相关 `site_imports` 状态、标签、来源和日期也会导出；包保留原始库存，后续发布必须按 completed/legacy 口径挑选，不能直接把失败任务行算入报表。
- 配置：站点/团队、成员和站点 Guest、邀请的非敏感元数据、目标及属性条件、已保存分群、tracker 配置、屏蔽规则、邮件收件人、分享链接/API Key 的非敏感元数据。站点相关配置只取选中站点；团队成员取所属团队的直接成员和选中站点需要的 Guest，不带入其他站点 Guest 权限。共享团队信息保留源 ID，未来导入需要明确团队/站点映射。
- 密码哈希、2FA 密钥、登录会话、OAuth 凭证、API Key 哈希/前缀、分享 slug/密码和邀请 token 不导出。包内 `rotationRequired` 记录重建、重新授权或重新邀请事项；工具不会创建用户、授予权限或发送邮件。
- CE 缺少的配置表/可选字段会记录在 `missingTables` / `missingColumns`；核心表/字段、未知分析列、非支持类型或引擎会直接拒绝，要求更新适配器。没有自动兼容任意旧版 CE。

ClickHouse 数值在 SQL 输出前转换成十进制字符串，保持 UInt64 和 Decimal 精度。PostgreSQL 所有 ID 同样先转成字符串。timestamp/start 显式格式化为 UTC；事件按事件 UTC 日、会话按开始 UTC 日分文件，跨午夜的完整会话保留结束时间。历史 `date` 仍是源报表的日历日期，后续必须使用对应站点时区解释，不能误当成 UTC 发生时刻。

CE 原始事件不保证唯一 ID，也没有可证明同时间戳内行为顺序的序号。包标记 `eventOrder=timestamp-only`；`ceReceiptId` 用快照 ID + 文件身份 + 文件 SHA256 + 行位置标识导入记录。因此完全相同的真实重复事件依然各保留一行，重试同一位置不会生成新身份。**文件排序和行位置不能用来编造严格漏斗顺序。** 目标端保留 timestamp-only 标记；漏斗和路径排除含同秒行为事件的会话，并返回候选、参与、排除数量。普通计数报表仍保留所有合法重复事件。

## 文件、恢复与限制

文件名为 `表名--源站点ID--日期.ndjson`，另含 `config.json`、`manifest.json`、`manifest.sha256`。新文件权限为 600，新目录为 700；配置包含邮箱和 IP 屏蔽规则等私密数据，应当按数据库备份保护。SHA256 用于发现损坏或内容变化，不替代来源认证。

每个分区先写 `.partial`，流式核对记录、行数和边界，fsync 后原子更名，再持久化 manifest。中断后重跑同一命令会先重新检查源指纹、配置和已完成文件；已完成文件不重新下载，未完成分区整块重建。源改变或已完成文件损坏时拒绝复用，不能默默追加第二份。全部文件完成且二次源检查通过后才标记 complete。

`.export.lock` 阻止并行导出进程覆盖同一个目录。正常错误会释放锁；SIGKILL/断电后需要核对锁内主机与 PID 确认旧进程已停止，才删除该锁续跑。不要在旧进程仍运行时解除锁。离线校验拒绝不完整包、未释放锁、多余文件、非普通文件、符号链接、路径穿越、错误行数及校验和。

| 边界 | 当前值 |
|---|---:|
| 同时读取 ClickHouse 分区 | 1 |
| ClickHouse 查询线程 / 内存参数 | 1 / 256 MiB |
| 外部排序阈值 / 单查询时限 | 64 MiB / 120 秒 |
| 单条 NDJSON 记录 | 2 MiB |
| 单分区文件 / 行数 | 2 GiB / 1000 万 |
| 整包文件 / 元数据 / 数据 | 最多 4 万 / manifest 8 MiB / 总计 128 GiB |
| 配置 | 16 MiB / 最多 10 万行，16 行一页 |

manifest 实际字节限制优先于文件数量上限；导出前会估算最终文件描述符大小，超限要求减少站点数。资源参数不是峰值内存、吞吐或大型站点验收结论。


## 目标端存储引擎（内部接口）

`AnalyticsStore.stageCeImport` 仅供 analytics owner 进程使用；输入包含已授权的 team/site、源 site ID、源时区和明确的半开 UTC 接管范围 `[start,end)`。文件路径来自已绑定任务身份的受控 spool，没有接收任意路径的 HTTP 接口，也不能另起进程打开正在使用的 DuckDB。

```mermaid
flowchart LR
  Package[校验 manifest / 配置 / 文件] --> Stage[128 行或约 1 MiB 批次暂存]
  Stage --> Check[完整会话 / 计数 / 原始范围对账]
  Check --> Ready[ready：报表不可见]
  Ready --> Coverage[再次检查原生及历史覆盖]
  Coverage --> Commit[单个事务：事件 + 会话 + 旧历史 + 覆盖账本]
  Commit --> Published[已发布报表]
  Published --> Revoke[单个事务撤销本次所有数据]
```

- 原始行和规范化行都留在暂存审计表。访客、会话按快照/源站点/目标站点命名空间映射；文件位置仅用于 receipt 幂等身份。全站会话 ID 重复、事件无会话、访客不匹配、行为时间越界、行为事件/页面计数不一致会阻止就绪。缺失源配置的旧历史不能自动猜测归属。
- CE `engagement` 不计入会话 events/pageviews，允许晚于会话表的最后行为时间；目标会话 last_at 延伸到最后参与事件，行为时长仍保留源值。原始 interactive 是 CE 虚拟字段，无法恢复，使用 `interactive_known=false` 标记，不用于重算源跳出率。
- 旧历史保留独立来源及完整自然日范围。仅 completed 来源可发布；单个已完成 legacy 来源同时关联 import_id=0。failed/importing/pending 的原始行保留在审计暂存中，结果摘要明确排除来源数；多个 legacy 或未知来源需要显式映射。十类历史与原始事件必须同事务发布和撤销，子来源不能单独操作。
- 原始接管区间包含没有事件的时段，发布后同区间原生写入/其他历史回填也会拒绝，防止在空白日重新叠加历史。历史覆盖与原始区间重叠时不自动取舍。
- 配置只暂存所映射站点、所属团队的直接成员及该站点的 Guest/邀请；不会在一个团队库里保存其他站点 Guest 或其他团队的私密配置。此步骤不创建账户、不授予权限、不发送邀请；管理员可另行选择应用已支持的基础配置，范围见下文。
- “包含导入历史”开关也控制 CE 原始事件。漏斗和路径遇到同秒行为事件时排除整个候选会话，并显示覆盖数；这是一项保守限制，不声称已对顺序不明的历史给出精确转换率。城市数字 ID、浏览器/系统版本和报告币种保留，但全部报表维度尚未展示。
- 每次数据库操作仍受串行队列、15 秒中断和 DuckDB 全局资源设置限制；无法在预算内完成的大包会失败并保持不可见，不代表已经完成 128 GiB 规模验收。发布故障注入验证了事务回滚，尚不等于磁盘满/断电/进程 SIGKILL 演练。

## 已验证与剩余工作

- 文件/HTTP 单元检查覆盖：重复事件、精度、跨日会话、拆分 UTF-8、截断流、错站点、错误类型/日期、恢复、来源改变、文件篡改、重复有效会话、路径和符号链接边界。
- 实际 PostgreSQL 17 + ClickHouse 24.12.6.70，独立临时容器和随机测试数据库；SELECT-only 账户不能写入。1 项源端到 DuckDB 集成检查、48 次断言通过，导出 13 个分区文件、14 行合成数据；三条正负会话版本变成一条，十类历史表保留 import_id 和超安全整数，密码/密钥不进入包，重新运行不重复，源新增分片后拒绝续跑。
- 这些是人工构造的公开 schema fixture，并非用户实际 CE 数据库迁移。复制引擎、巨大分区、源端磁盘满/断电、真实源实例逐日与 Top N 对账尚未验收。
- 目标端新增 8 项真实 DuckDB 测试、61 次断言：暂存不可见、原子发布/撤销、重复包和范围冲突、UInt64/Decimal 与属性精度、跨日/engagement、legacy 历史、来源状态、同秒歧义、分块恢复、注入发布失败后的事务回滚和跨站点配置隔离。
- 下一步：完整 SQLite 配置映射与权限迁移、真实实例逐日 PV/事件/会话/UV/目标差异对账、大文件与进程/磁盘故障、完整配置与分析数据的切换编排。Evumi 的正常部署不需要 PostgreSQL 或 ClickHouse。

参考固定源码：[会话引擎与版本键](https://github.com/plausible/analytics/blob/v3.2.1/priv/data_migrations/VersionedSessions/sql/create-sessions-tmp-table.sql.eex)、[事件 schema](https://github.com/plausible/analytics/blob/v3.2.1/lib/plausible/clickhouse_event_v2.ex)、[会话 schema](https://github.com/plausible/analytics/blob/v3.2.1/lib/plausible/clickhouse_session_v2.ex)、[旧历史来源状态](https://github.com/plausible/analytics/blob/v3.2.1/lib/plausible/imported/site_import.ex)、[站点 Guest](https://github.com/plausible/analytics/blob/v3.2.1/lib/plausible/teams/guest_membership.ex)。

## 目录上传与发布

1. 在目标站点设置 → 历史导入 → 迁移 Plausible CE 原始数据选择完整导出目录（不含 `.export.lock`、嵌套目录或额外文件）。选择源站点与明确的 UTC 半开原始接管范围。来源时区从配置读取，服务端再次核验。
2. 浏览器按 8 MiB 分块顺序上传。文件名/大小/SHA256 必须与完整 manifest 一致，不能传入服务器路径。每块 fsync 后才提交 SQLite 偏移量；失去响应后重复提交返回已保存进度，重选同一目录和映射会复用任务。进程中断留下的未提交尾部在重试时截断。文件校验失败会把该文件偏移重置为 0。
3. 所有文件完整且配置白名单检查通过后，持久化绑定 team/site/source-site/UTC 范围及包校验和的描述文件，再在一个 SQLite 事务中记 queued 和 outbox。Redis 暂时离线不会丢失已接受的任务。队列只携带任务/团队/站点 ID、描述文件 SHA256 和 `ce` 类型，不包含路径、源数据库凭据、邮箱或配置。
4. analytics owner 从 spool 解析描述文件并验证归属，通过原有单连接串行门执行暂存和对账。BullMQ 导入队列全局并发 1；文件和配置仍在读取时重新校验。
5. 管理员预览事件、会话、原始/历史范围、排除来源与顺序不明的会话。相同历史来源/范围归并展示；数据重叠会禁用发布，目标事务内再次检查覆盖。Viewer 可读预览，但不能上传、发布、重试或撤销。
6. 撤销先持久化 revoking 并删除 outbox，阻止新的任务分发，再移除队列任务、目标数据和 spool；正在处理的任务等待完成后重试清理。控制进程重启或 analytics 暂时离线后会继续恢复清理；全部删除前不释放配额。配置应用独立于统计数据；已应用的配置不会随统计数据移除，仍可从已移除记录中查看或撤销。发布按钮明确为「发布统计数据」。

默认所有团队合计最多保留 20 个有效 CE 迁移任务、8 GiB 源包预留量（包含 manifest）。通过 `CE_IMPORT_SPOOL_BYTES` 配置，最高 128 GiB；不是对磁盘空间或 DuckDB 暂存大小的保证。暂存原始/规范化数据、索引和目标库需要另预留空间。元数据同时最多读取一个请求，文件上传同时最多两个；每个任务互斥。当前控制面须单进程部署，不能通过多个 app 副本共享 SQLite 来绕过进程内上传锁。

HTTP 路径均绑定当前授权站点：`/api/sites/:id/ce-imports` 创建/列出，`/:runId/files/:filename?offset=N` 上传，`/:runId/complete` 持久排队，`/:runId/{preview,publish,retry,revoke}` 管理。客户端不接触 DuckDB 文件，也不直接连接源 PostgreSQL/ClickHouse。

本轮验证包括 8 MiB + 1 KiB 分块中断续传、未提交尾部、错误校验和、越权、配额、Redis 离线 outbox、处理中撤销和 analytics 离线恢复，以及 Docker 中实际 HTTP → BullMQ → DuckDB → 发布/查询/撤销。合成数据只用于 `demo.evumi.test` 和隔离单元 fixture。浏览器文件输入使用合成 FileList 验证（自动化工具的系统目录选择受路径配置限制），系统目录选择器本身与 128 GiB 大包仍未验收。


## 配置预览、应用与撤销

管理员在 CE 迁移记录中点击「配置」。源包必须先通过后台校验；所有项目默认不选，逐项显示当前值、导入后值及冲突原因。统计数据与配置分别发布，修改时区可能改变已有报表日界线，应在预览时核对。

| 当前可应用 | 规则 |
|---|---|
| 报表时区 | 显式替换当前时区 |
| 事件 / 页面 / 滚动深度目标 | 最多三个事件属性等值条件、* / ** 页面通配符、0–100 滚动阈值完整保存；只新增，相同规则与名称不重复，同名不同规则或同规则不同名称标为冲突；最多 1000 个目标 |
| IP / 国家 / 页面 deny 规则 | 与当前列表去重合并，规则须通过现有输入校验；含 allow 的整组不迁移 |
| 主机名规则 | 按 CE 的 allow 语义整体替换采集主机名允许列表；`*` / `**` 匹配任意字符，其他字符按字面匹配。存在规则但没有 allow 时拒绝所有主机名；deny 条目不会被转换为黑名单 |
| 统计脚本选项 | 六个选项都明确，且 404/表单追踪关闭时，整体替换；之后需重新复制脚本到网站 |

主机名允许列表用于网页事件主机名（去掉 `www.` 前缀后的值），不替换基本设置中的允许域名/CORS 策略，也不清除既有屏蔽规则。两者共同生效；例如迁入 `*.example.com` 不会允许来自未获准 Origin 的请求。列表在「流量屏蔽 → 主机名」中可查看、编辑或关闭，关闭与启用但列表为空是两种不同状态。源包没有主机名规则时不修改现有配置；未知 action 或无法校验的模式会使整组不可选，不能部分导入。匹配器不用可回溯正则，避免多个通配符影响采集耗时。

允许的自定义属性、成员/Guest/邀请权限、保存分群、邮件报告、公开/共享配置仍未完成映射；预览会指出受影响项目，不丢弃条件后导入。应用过程不会发送邀请或邮件，不迁移源登录凭证、OAuth 密钥或分享 token。

提交时服务端重新校验管理员权限、来源归属和预览 token。目标创建、设置修改及 before/after 审计记录在同一 SQLite 事务中提交；中途失败全部回滚。同一 token 与选项重复提交返回原记录。数据变化后旧 token 返回冲突，需刷新预览。

撤销只还原本次触及字段并删除本次创建的目标。如果任何一项已被手动修改，整体撤销被拒绝，当前值保持不变；「刷新状态」可重新核对冲突。每个迁移记录只允许一次配置应用；撤销后保留审计记录，不重新使用旧预览。移除统计数据不会删除配置审计记录。

对应接口为管理员专用的 `GET /api/sites/:id/ce-imports/:runId/configuration` 及 `POST .../configuration/{apply,rollback}`；预览不返回源成员邮箱或完整配置包。SQLite migration 7 持久化应用记录，migration 8 扩展目标规则；既有目标 ID 和旧应用记录保持可读、可撤销。

完整 1000 个目标与六项基础配置（含国家和主机名允许列表）的选择应用及撤销边界已验证。验证了过期预览、未知选项、权限变更、跨站点来源、应用事务故障、幂等、重启、手动改动冲突，以及原始数据移除后独立撤销。CE 屏蔽规则 UUID、tracker Nanoid 和整数 ID 分别验证，避免把合法 UUID 误当成数字 ID 拒绝。真实隔离 PG/CH fixture 也已覆盖 UUID/Nanoid 导出，但未替代生产源迁移。

主机名行为依据：[Shields.hostname_allowed?](https://github.com/plausible/analytics/blob/v3.2.1/lib/plausible/shields.ex)、[HostnameRuleCache](https://github.com/plausible/analytics/blob/v3.2.1/lib/plausible/shield/hostname_rule_cache.ex)。旧版已经应用的配置审计不重写，可先撤销后创建新的迁移任务；升级不会自动更改任何现存站点的采集策略。

源码依据：[PageRule](https://github.com/plausible/analytics/blob/v3.2.1/lib/plausible/shield/page_rule.ex)、[HostnameRule](https://github.com/plausible/analytics/blob/v3.2.1/lib/plausible/shield/hostname_rule.ex)、[Nanoid 类型](https://github.com/plausible/analytics/blob/v3.2.1/lib/plausible/ecto/types/nanoid.ex)。

## 目标统计与模板

目标列表和筛选使用完整规则，事件条件全部满足才命中。* / ** 均可跨路径分隔符；按 CE 规则处理通配符表达式中的 | 选择。滚动目标匹配 engagement 的 scroll_depth >= 阈值且 <= 100，以独立访客计数，不把重复滚动上报显示成总转化次数。保存的漏斗复制规则快照，后续修改目标不会悄悄修改漏斗版本。严格模式忽略不命中滚动步骤的被动 engagement 上报；匹配的每一步仍消费不同事件。

原始 CE / 本地事件支持全部规则。CSV/GA4 日汇总仍可参与精确页面/事件目标及这些目标的筛选；复杂属性、跨页面通配符和滚动不能从汇总中重建独立访客，明确排除相应历史范围。分子分母覆盖范围不同时不展示转化率。

目标筛选只接受当前站点的目标 ID，由已认证服务端解析，不能通过客户端伪造规则覆盖存储值；已删除或跨站点目标返回 404，用户可移除筛选。

源码依据：[CE Goal](https://github.com/plausible/analytics/blob/v3.2.1/lib/plausible/goal.ex)、[CE Stats.Goals](https://github.com/plausible/analytics/blob/v3.2.1/lib/plausible/stats/goals.ex)、[CE path wildcard](https://github.com/plausible/analytics/blob/v3.2.1/lib/plausible/stats/filters/utils.ex)。
