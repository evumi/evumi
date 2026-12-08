<p align="center"><img src="apps/web/public/brand/evumi-icon.png" width="72" height="72" alt="Evumi 水獭标志" /></p>

# Evumi Analytics

[English](README.md) · **简体中文** · [evumi.dev](https://evumi.dev)

Evumi 是基于 DuckDB 的轻量、自托管、MIT 开源网站分析工具，支持流量统计、实时访客、收入归因、转化漏斗、群组留存与路径探索。兼容 Plausible 事件上报，按团队隔离数据。

<p align="center"><img src="docs/brand/social-preview.png" alt="Evumi — 基于 DuckDB 的自托管网站分析" width="100%" /></p>

采用 Bun workspace、Elysia 和 TanStack Start，使用 SQLite 管理账户与配置、BullMQ 和 Redis 管理后台任务、DuckDB 存储与查询分析数据。部署无需 PostgreSQL 或 ClickHouse。

**持续开发中。** 已提供自托管版本，完整 V1 的功能与生产验收仍在推进。完整范围见 [实施计划](docs/v1-plan.md)，已实现功能、验证结果与待办见 [进度记录](docs/progress.md)。

源码以 MIT 协议开源在 [`evumi/evumi`](https://github.com/evumi/evumi)（见 [LICENSE](LICENSE) 与 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)）；SDK 为 `@evumi/tracker`。发布、安装和升级说明见 [GitHub 发布说明](docs/publishing.md)。

## 版本发布

普通分支和 PR 提交只执行单测。`v*` 标签触发 Docker 镜像（Linux amd64/arm64）、tracker 包、校验文件和 Release 发布；日志引用 [CHANGELOG.md](CHANGELOG.md)，footer 展示当前版本并链接对应 Release。发布流程与镜像拉取见 [发布说明](docs/publishing.md)。

## AI 接入

在 **站点设置 → AI 接入** 复制或下载 `SKILL.md`，放到项目的 `.agents/skills/evumi-integration/SKILL.md`（Claude Code 可使用 `.claude/skills/evumi-integration/SKILL.md`）。文件自动包含当前站点配置、SDK 框架示例、采集验证步骤，以及通过 OAuth 连接 MCP 查询统计的说明，不包含凭证。也包含地理归因、国家／地区／城市展示、未知位置、实时窗口，以及地理维度 MCP 查询示例。[通用 Skill 源文件](skills/evumi-integration/SKILL.md) 也保存在仓库。MCP 授权需另行在浏览器中完成。

## 服务端结构

服务端按业务划分 Elysia 模块：`index.ts` 启停进程，`server.ts` 组装插件，`module/` 按业务注册路由，`services/` 处理业务与外部服务，`plugins/` 提供会话鉴权，`middleware/` 统一来源校验和错误响应。模块导入不会启动后台任务；`runtime.ts` 统一管理数据库、队列、worker 和关闭流程。具体边界见 [服务端架构](docs/server-architecture.md)。

## 本地开发

需要 Bun 1.4.4 和 Redis 7。SQLite 是文件数据库，不需要独立数据库服务。可以直接设置 `SQLITE_PATH`、`REDIS_URL` 使用现有存储。

```sh
bun install --frozen-lockfile
cp .env.example .env
# 分别用 openssl rand -hex 32 生成 BETTER_AUTH_SECRET、INTERNAL_API_SECRET
# 在 .env 中配置 SQLite 路径、现有 Redis 地址以及 APP_URL
bun run tracker:build
bun run sdk:pack
BOOTSTRAP_EMAIL=owner@example.com BOOTSTRAP_PASSWORD='replace-with-a-long-password' BOOTSTRAP_DOMAIN=example.com bun run bootstrap
bun run dev:analytics
# 第二个终端
bun run dev
# 第三个终端；开发时 APP_URL 设为 http://localhost:3000
bun run dev:web
```

执行 `bun run build` 后，`bun run dev` 同时提供编译后的前端与 API，默认访问 `http://localhost:8787`。

## Docker Compose

使用宿主机 Nginx 时，应用升级可采用[蓝绿部署脚本](docs/rolling-deploy.md)，先验证新应用再切换流量；应用单独升级时不重启 Redis 和分析服务。

让 AI 协助部署到自己的服务器，可使用
[skills/evumi-deployment/SKILL.md](skills/evumi-deployment/SKILL.md)。覆盖 Docker、
外部 Redis/SQLite、私有 R2、Resend、GeoIP 配置、HTTPS、验收和升级回滚。将整个
`skills/evumi-deployment` 目录复制到工作项目的 `.agents/skills/evumi-deployment`
（Claude Code 使用 `.claude/skills/evumi-deployment`），然后说：
**“使用 $evumi-deployment，把 Evumi 部署到我的服务器，域名 analytics.example.com，
复用已有 Redis，使用私有 R2 和 Resend 发件域名，保留服务器上的其他服务。”**
通过既有私密渠道提供服务器访问方式，不要把凭据写进 Skill 文件。

先在 `.env` 设置 `APP_URL`、两个独立随机密钥。若使用 Compose 的 Redis，删除 `.env` 中示例 `REDIS_URL`，使用服务默认值。不要在容器中使用 `localhost` 连接其他容器。

```sh
# 无现有 Redis：启动完整依赖
docker compose --profile local-redis up --build -d
# 有现有 Redis：配置 REDIS_URL=redis://... 或 rediss://... 后
docker compose up --build -d
# 首次初始化；只允许数据库没有用户时执行
docker compose exec -e BOOTSTRAP_EMAIL=owner@example.com -e BOOTSTRAP_PASSWORD='replace-with-a-long-password' -e BOOTSTRAP_DOMAIN=example.com app bun run bootstrap
```

默认仅绑定本机 8787，由反向代理提供 HTTPS。可信代理必须覆盖 `X-Forwarded-For`，确认后才能启用 `TRUST_PROXY=true`。未经确认不读取客户端伪造的转发 IP。`TRUSTED_PROXIES`（IP、CIDR、`loopback`、`private`、`cloudflare`）则只信任所列代理发来的转发与位置请求头，采集和限流都取 `X-Forwarded-For` 从右数第一个不可信地址（遇到 Cloudflare 一跳时取 `CF-Connecting-IP`）；它不能代替把源站锁定为只接受自己的边缘。访客位置来自本地 MMDB（`IP_GEOLOCATION_DB`），也可以读取可信边缘的位置请求头（`GEO_HEADERS=berth,cloudflare,vercel,cloudfront`），见[地理位置](docs/geolocation.md)。

`SQLITE_DATA_DIR` 可设为宿主机已有目录，里面的数据库命名为 `control.sqlite`；非 Docker 运行可以通过 `SQLITE_PATH` 使用任意受控文件路径。DuckDB 数据单独挂载 `ANALYTICS_DATA_DIR`。文件目录需要容器 bun 用户有写权限。SQLite 远程 URL 不等于 SQLite 文件，远程 libSQL 适配尚未实现。

不要扩容 analytics 副本。一个进程持有目录的 DuckDB 写锁，统一控制内存与附件数量。备份需同时保存 SQLite、团队 DuckDB 及 Redis；在线复制正在写入的文件不是一致性备份。正式备份恢复工具属于后续验收任务。

## 接入

```html
<script defer data-domain="example.com" src="https://analytics.example.com/js/script.js"></script>
```

原版 Plausible tracker 保存在 `packages/tracker-assets/vendor`，固定 v3.2.1、校验 SHA-256，并保留 MIT 许可证。没有重写 tracker。支持按功能名组合的原版脚本变体（如 `script.outbound-links.tagged-events.js`），并提供 `plausible.*.js` 路径别名；新式按站点生成脚本的 URL 适配尚在计划中。

采集接口 `/api/event` 接受 JSON 与 `text/plain`；正常事件只有 BullMQ 接受后才返回不带 dropped 标记的 202；机器人返回的 202 带 dropped 标记，另以尽力而为方式记录。重试通过持久化 receipt / batch 标识去重，真实重复点击保留。Redis 建议 AOF + noeviction；AOF everysec 不保证主机突然断电时零丢失。

队列使用持久 FIFO 账本约束延迟重试与 stalled 恢复，临时存储故障会退避重试；不可恢复错误只暂停对应分区的消费，新事件仍可入队缓冲，避免后续事件越过失败批次。达到容量或顺序账本损坏才拒绝接收。升级旧开发版前须先排空旧队列；状态查询和修复后恢复命令见 [采集顺序与故障恢复](docs/ingest-recovery.md)。

站点设置 → 安装脚本提供 HTML、JavaScript、React、Next.js App/Pages、TanStack Router/Start、Vue、Electron 和 HTTP 接入向导。框架共用 `@evumi/tracker`，支持 `:id` 路径归并；Electron 使用 `/electron` 入口，在隔离的 renderer 中处理 file / Hash / 自定义协议。直接使用 `npm install @evumi/tracker` 从公共 npm 安装。`apiHost` 指定你自部署的 Evumi origin，`domain` 指定被统计站点。实例内 `/sdk/evumi-tracker-<version>.tgz` 下载和 GitHub Packages 镜像继续保留。见 [SDK 文档](packages/tracker/README.md)。

## Stats / Sites API

账户菜单 → API 密钥，可创建团队或限定站点范围的密钥，并设置有效期与撤销。支持 `/api/v2/query` 与 v1 的实时访客、汇总、时间序列、排行四个 GET 入口；使用 Bearer，不能以网页登录 Cookie 代替。完整兼容尚未验收，使用和具体缺口见 [Stats v2](docs/stats-api.md) 与 [Stats v1](docs/stats-api-v1.md)。

管理密钥可调用 Sites API 创建/更新站点、维护目标与属性，并与网页配置共用数据。默认仍为只读 Stats；旧密钥权限不变。完整管理接口未完成，见 [Sites API](docs/sites-api.md)。

## 历史导入

站点设置 → 历史导入支持 Plausible 标准 ZIP/CSV/CSV.gz 的上传、分块校验、发布预览、独立历史报表和撤销。管理员操作；发布前阻止重复包、日期重叠和原生数据冲突。Compose 新增 `evumi-imports` 共享暂存卷，非 Docker 通过 `IMPORTS_DATA_DIR` 指定两个服务可访问的目录。

历史汇总已并入概览、趋势、兼容维度的排行与目标。Google OAuth 选择 GA4 资源、按日分页下载、恢复/重试、质量预览和发布流程也已实现；真实 Google 授权和资源对账仍未验收。原始 CE 迁移尚未完成。见 [Plausible 历史导入](docs/plausible-imports.md) 与 [GA4 导入及恢复说明](docs/ga4-imports.md)。

## 已验证的容量

当前未发布代码在 OrbStack 的 Linux arm64 环境压测：三个容器固定到同一 CPU，配额合计 **1 CPU / 896MiB**，禁止 swap。这不是实机 1GiB VPS；宿主系统、Docker、TLS 和负载生成器不在容器预算内，未加载 GeoIP 数据库。

| 场景 | 时长 | 接受 / 实际落库 | 接收 P95 | 停止发送后排空 |
| --- | --- | --- | --- | --- |
| 每秒 100 条事件 | 5 分钟 | 30,000 / 30,000 | 143ms | 1.42 秒 |
| 每秒 25 条事件 + 连续查询 | 3 分钟 | 4,500 / 4,500 | 115ms | 0.61 秒 |

使用 **3 个团队、6 个站点和不同模拟访客**，起始已有 275,715 条事件；逐站核对全部一致，无事件拒绝、OOM 或容器重启。混合负载完成 1,393 次查询（7.74 次/秒），查询 P95 为 204ms，三个容器的总内存采样峰值为 587MiB。以上是通过验证的负载，**尚未确定绝对最大容量，也不代表能持续处理每秒 1 万事件**。更大历史数据、更多属性值、导入及硬件差异都会影响结果；这些结果不适用于已发布的 v0.1.0 镜像。

独立停机测试在 analytics 关闭期间向 Redis 缓冲 **10,000 / 10,000 条事件**，数据库仍停机时重启接收端，再恢复 analytics，**4.49 秒全部补写**且逐站数量一致。发送耗时 146.82 秒，最多 256 个并发请求，接收 P95 为 5.42 秒。该结果证明有界队列的故障缓冲与恢复，不代表能瞬间接收一万或一百万个请求；Redis 内存仍有容量上限。

### DuckDB 存储微基准

进程内 DuckDB 1.5.6，使用 analytics 进程的限制（单线程、256MB）和合成数据，在 Apple Silicon（darwin arm64）上运行。不含 HTTP、队列和容器限制，不是容量结论。证据见 [2026-11-12-duckdb-storage.json](benchmarks/results/2026-11-12-duckdb-storage.json)。

| 事件表 | 带 `id` 主键 | 无主键（当前） |
| --- | --- | --- |
| 100 万事件：文件 / 写入后内存 | 203MB / 107MB | 59MB / 9.4MB |
| 100 万事件：每批 128 条（含去重）p50 / p95 | 1.52 / 2.20ms | 2.32 / 2.59ms |
| 300 万事件 | 首个批次内存不足失败 | 177MB / 10MB，p50 2.18ms |

无主键时去重只扫描 ±10 分钟回执窗口，成本随窗口内事件数增长（本基准约 12 万行，每 10ms 一条），因此每批比索引点查略慢，但不再受内存上限约束。已有带主键的 300 万事件表在 256MB 下 2.1 秒重建完成；DuckDB 文件保持历史最大体积（694 → 509MB），空闲块供后续写入复用。

| 按日分桶，America/New_York，300 万事件 | 逐行 `timezone()` | 内联偏移 |
| --- | --- | --- |
| 仅分桶 | 484ms | 127ms |
| 365 天序列（含独立访客） | 377ms | 201ms |
| 30 天序列（含独立访客） | 61ms | 47ms |

两种分桶结果逐行一致。复现命令：`bun run packages/analytics/benchmarks/storage.ts`。

完整方法、限制、证据和复现命令见 [压测文档](benchmarks/README.md)。

## 验证

```sh
bun run check
bun run test
bun run test:integration
bun run build
```

内存限制是配置，不是性能验收结论。完整 24 小时压力测试、Plausible 指标差异对账、导入及故障恢复完成前，不建议生产切换。

CE 原始事件、有效会话和配置的源端导出可使用 `bun run ce:migrate`，支持冻结快照、分区恢复和离线校验，详见 [CE 快照迁移包](docs/ce-migration.md)。目标端已支持目录上传/队列/暂存/会话对账/原子发布/撤销，以及基础配置选择应用/撤销；完整权限配置映射和真实源对账未完成，不能当成已完成替换；Evumi 的正常部署仍不需要 PostgreSQL/ClickHouse。

## 采集识别与 MCP

默认兼容 Plausible 的无 Cookie 访客识别，可选开启第一方浏览器匿名 ID。已接入已知机器人识别、垃圾来源/IP/CIDR/国家屏蔽、会话首次归因及事务幂等。机器人使用独立低优先级团队队列和数据表，在「更多 → 机器人流量」查询、搜索和分页；不计入正常指标，容量不足时允许省略。手动屏蔽和垃圾来源仍直接丢弃。实现边界与测试见 [采集与落库审查](docs/collection-and-identity.md)。

MCP 使用 Better Auth 浏览器 OAuth，授权时选择站点，可在设置撤销。见 [MCP 接入](docs/mcp.md)。

## 团队队列与对象存储

每团队独立持久队列和 DuckDB 数据库，固定数量 worker 轮转消费。按批次去重、计算会话变化、批量 SQL 事务提交；COMMIT 后确认队列。默认本地卷，可选实验性 S3/R2 扩展，缓存独立受限。当前按团队建库；按站点建库尚未作为配置开放。实现、配置与验收边界见 [DuckDB 存储](docs/duckdb-storage.md)。

## 邮箱登录、组织与公开报表

会话、组织与 MCP OAuth 统一使用 Better Auth。配置 `RESEND_API_KEY` 和已在
Resend 验证域名的 `EMAIL_FROM`，即可启用六位邮箱验证码；`ALLOW_SIGNUP=true`
允许验证邮箱后注册。验证码十分钟有效，已设置密码的账户仍可切换密码登录。
发信失败会显示错误；初始化空数据库的 bootstrap 命令不受邮件配置影响。

站点默认私有。团队管理员可在「站点设置 → 可见性」开启公开报表，匿名用户只能
读取统计，不能进入设置或修改数据。权限由服务端逐次检查，公开响应不包含成员邮箱、
Google 凭证或 API 密钥。

如需自举统计，单独创建当前应用域名的私有站点，将 `SELF_TRACKING_DOMAIN` 设置为该
域名。应用使用同一套 SDK，租户路径归一为 `/:domain`，不发送查询参数或来源 URL。

浏览器识别优先匹配微信、企业微信、QQ、支付宝、微博、钉钉、抖音等明确的应用标记。
隐藏自身标记的浏览器无法可靠区分；历史记录未保存原始 User-Agent，不能追溯重算。

## 文档与账户设置

[Markdown 文档](docs-site/README.md) 随应用部署在本站 `/docs`，无需额外文档服务。修改 MDX 指南后构建并部署即可更新。API 参考页与 `/api/openapi.json` 使用同一份接口定义，接口修改后执行 `bun run docs:sync`。也可通过 `npm --prefix docs-site ci`、`bun run docs:dev` 使用同源内容预览独立 Mintlify 站点。

团队所有者和管理员可在团队设置编辑名称/标志、成员角色、生成绑定邮箱的邀请链接，并保存团队的 Google OAuth Client ID/Secret；各站点单独授权 SEO/GA4。Secret 用服务器 `TOKEN_ENCRYPTION_KEY` 加密，修改客户端 ID 后需重新授权。Google 环境变量仅作为未配置团队的兼容回退。个人设置提供资料与密码修改，以及可选的两步验证：身份验证器应用（TOTP，每个验证码只能使用一次）、一次性备用码和可选的 30 天信任设备，密码登录和邮箱验证码登录都需通过；连续输错会逐级延长锁定并邮件通知账户所有者（[指南](docs-site/guides/two-factor.mdx)）。

平台管理员独立于团队角色。全新安装 bootstrap 会为指定所有者授予此角色；已有账户可在服务器运行 `bun scripts/admin.ts grant owner@example.com`，另有 `status` / `revoke`。用户同时丢失身份验证器和备用码时，`bun scripts/admin.ts disable-2fa user@example.com` 会关闭其两步验证、退出所有会话并撤销其 MCP/SDK 的 OAuth 令牌。管理员设置只查看用户、团队和站点基本情况，不绕过私有统计权限。

### 控制台语言与界面开发

账户菜单的「语言」可切换中文和英文，登录页与公开页面也提供入口。第一方 `evumi-locale` Cookie 保存选择，不改变报表分享链接。数量达到 5,000 后采用 k 缩写，导出和 API 保留精确值。

翻译在 [`packages/i18n/messages`](packages/i18n/messages)，使用 Paraglide JS 编译。编辑后运行 `bun run i18n:compile`；网页构建、`bun run check` 和 `bun run test` 也会生成代码。SSR 按请求隔离语言，修改翻译须同步两个目录文件，不翻译 API 字段、域名、原始事件名或改变站点时区。`docs-site` API 文档统一英文。

团队设置分为基本设置、成员与邀请、集成三个独立路径；手机显示顶部导航，角色与写入权限始终由 Better Auth 服务端检查。

完整英文文档随 Evumi 部署在 `/docs`，包含接入指南、API 参数、请求示例与错误说明。编辑 `docs-site/*.mdx`、`docs-site/guides/*.mdx` 即可更新，无需额外文档服务。账户设置统一为个人资料 / 密码安全 / API 密钥导航，个人头像使用 Oreo 选择器。
