# GeoIP 接入

AI 部署请使用[部署 Skill 的 GeoIP 步骤](../skills/evumi-deployment/references/server.md#geoip-and-geographic-reporting)；接入项目、解释位置与通过 MCP 查询国家／地区／城市，请使用[接入 Skill 的地理口径](../skills/evumi-integration/SKILL.md#geographic-reporting-collect-display-and-query)。站点设置下载的 `SKILL.md` 包含相同说明和本站配置，无须另外复制参考文件。开发地理界面时遵循[地理展示规范](../.agents/skills/evumi-design-system/references/geography.md)。

## 展示与统计口径

国家、地区、城市按会话首次位置归因。国家使用两位代码筛选，界面显示本地化名称；城市只表示 IP 对应的近似位置。默认列表单位是独立访客，排行底条相对最大行缩放，不是总访客占比。未知位置保留在列表与总数中，不能据此判为机器人；没有坐标不画城市点。概览当前访客覆盖最近 5 分钟，实时页覆盖最近 30 分钟，不能直接比较两个数字。

## 数据源与运行方式

参考 [Plausible CE v3.2.1 runtime](https://github.com/plausible/analytics/blob/v3.2.1/config/runtime.exs) 和 [ingestion/geolocation.ex](https://github.com/plausible/analytics/blob/v3.2.1/lib/plausible/ingestion/geolocation.ex)：CE 默认 DB-IP Country，支持 IP_GEOLOCATION_DB 自定义 MMDB，以及 MaxMind GeoLite2-City。Evumi 使用相同的本地数据库方式；DB-IP City Lite 无须 MaxMind 账户，适合先启用城市数据。

本地演示已下载 DB-IP City Lite 2026-10（126,998,165 字节，压缩包 SHA256 c839d407f85a1e0bddba354cef16b2c398182d1c34ed8d985555dce134b36b14）。库在 data/geoip/city.mmdb，被 Git/Docker build context 忽略，通过只读 volume 挂载。配置 GEOIP_DATA_DIR 为宿主目录，IP_GEOLOCATION_DB=/data/geoip/city.mmdb。部署无需联网查询 IP；未配置时保留未知，配置错误会阻止启动，避免默默丢失定位。

读取方式为 Bun mmap + mmdb-lib，无全库复制到 JS 堆；映射页面仍计入容器内存，需实测负载。城市只存国家、地区、城市和四舍五入到 0.1° 的近似中心；国家库不产生城市点。原始 IP 只在接收端参与定位/匿名标识/屏蔽判断，不进入队列、DuckDB 或日志。历史未知位置不会被猜测回填。代理部署需只允许可信反代接入，并正确覆写 X-Forwarded-For。

[DB-IP City Lite](https://db-ip.com/db/download/ip-to-city-lite) 按月更新，CC BY 4.0，定位精度有限。展示地图与位置的页面保留 DB-IP 链接。数据库替换采用下载新文件、校验、原子 rename，再重启 app；不要原地截断正在 mmap 的文件。不自动申请 MaxMind 账号或下载需接受账号条款的库。

Bun 1.3 在 mmap 时需要可写文件描述符。对于只读挂载，启动时复制一份到容器临时目录后私有映射；原始 MMDB 保持只读，额外约 127 MB 临时磁盘，不复制到 JavaScript 堆。不要在进程运行时截断工作文件。

## 边缘位置请求头（`GEO_HEADERS`）

参考 Umami 的 [Cloudflare headers](https://docs.umami.is/docs/enable-cloudflare-headers)，app 采集端可以同时读取可信边缘已经解析好的访客位置。`GEO_HEADERS` 是逗号分隔、按优先级排列的来源列表，默认为空（不读取）；名称写错会阻止启动。

| 来源 | 读取的请求头 | 说明 |
| --- | --- | --- |
| `berth` | `X-Berth-Client-Country`；访客地址改用 `X-Berth-Client-IP` | 只有国家。Berth 边缘会删除客户端自带的 `X-Berth-*` |
| `cloudflare` | `CF-IPCountry`、`CF-Region-Code`、`CF-Region`、`CF-IPCity`、`CF-IPLatitude`、`CF-IPLongitude` | 地区、城市和坐标需开启 Managed Transforms 里的 “Add visitor location headers” |
| `vercel` | `X-Vercel-IP-Country`、`-Country-Region`、`-City`（URL 编码）、`-Latitude`、`-Longitude` | |
| `cloudfront` | `CloudFront-Viewer-Country`、`-Country-Region`、`-Country-Region-Name`、`-City`、`-Latitude`、`-Longitude` | 需在源请求策略中转发这些头 |

合并规则：取第一个给出有效国家（两位代码，排除 `XX`、`T1`、`ZZ`）的来源。它与 MMDB 的国家一致时保留 MMDB 结果（含城市 ID 与近似坐标），且城市与地区始终来自同一来源：MMDB 没有城市而请求头有城市时，城市、地区和坐标一起取自请求头（MMDB 的地区被替换，即使请求头没有地区）；MMDB 有城市时，只有请求头给出同一城市（忽略大小写与重音差异）才用它补上缺少的地区；双方都没有城市时，请求头的地区只补上缺少的地区。所以只给国家的来源（如 Berth）不会抹掉已知城市，也不会出现“Austin, California”这种拼接；国家不一致或未配置 MMDB 时，存储边缘给出的位置。坐标同样只在有城市时保留，并四舍五入到 0.1°。城市名按 UTF-8 解码。请求头来源的城市没有 GeoNames ID，Stats API 的 `city` 维度把它归为 0。

**信任边界**：只有在客户端无法绕过该边缘直连源站时才能开启对应来源，否则访客可以自报国家，并影响站点的国家排除规则。Cloudflare 网关 Worker（`deploy/cloudflare-gateway/worker.ts`）把 `request.cf` 的位置以 `x-evumi-client-*` 发给源站（地区和城市名按 UTF-8 百分号编码），无需开启 Managed Transform；经过密钥认证的 origin gateway 解码后再把它们转成 `cf-*` 请求头（编码无效的值被丢弃），并删除 Berth 的 `X-Berth-Client-IP`、`X-Berth-Client-Country`：经 Worker 到达时它们描述的是 Worker 的 Cloudflare 出口，而不是访客；未认证的请求在那里会被删掉所有可伪造的位置头。用 nginx 直接接 Cloudflare 时，须把源站锁定为只接受自己 zone 的回源（Authenticated Origin Pulls 等）。`TRUSTED_PROXIES` 不能代替锁定源站：它让绕过 Cloudflare 直连 nginx 的客户端无法伪造 `CF-IPCountry`（见下文），但任何 Cloudflare 客户的 Worker 都从 Cloudflare 网段连入，其位置请求头并不是 Cloudflare 对访客的定位。`vercel`、`cloudfront` 没有内置网段，Berth 边缘只在经过它的路径上删除客户端的 `X-Berth-*`，所以这三个来源只能在边缘是到达源站（包括源站前的本机代理）的唯一路径时开启，或由本机代理删除未经边缘到达的请求里的这些请求头（含 `X-Berth-Client-IP`）。

**可信代理（`TRUSTED_PROXIES`）**：逗号分隔的 IP、CIDR（IPv4/IPv6，IPv4 映射的 IPv6 按 IPv4 处理，不接受带 `%` 的 IPv6 zone ID）与关键字 `loopback`（127.0.0.0/8、::1）、`private`（RFC 1918、100.64.0.0/10 共享地址/CGNAT、IPv6 ULA fc00::/7；不含 169.254.0.0/16、fe80::/10 链路本地地址，需要时显式列出）和 `cloudflare`（仓库内置的 Cloudflare 公布网段，见 `apps/server/src/services/trusted-proxies.ts` 注释中的来源与日期）。写错的条目会阻止启动；留空则保持上文行为不变。设置后：

- 直连对端（socket peer）不在列表中时，忽略所有转发头和 `GEO_HEADERS` 位置头，只用对端地址和本地 MMDB。
- 对端可信时，从对端开始向访客方向逐跳检查：`X-Forwarded-For` 从右往左，第一个不在列表中的地址就是访客；没有时对 `Forwarded: for=` 同样处理；仍没有时取链上最远的可信地址（内网访客），最后才是对端地址。`GEO_HEADERS` 含 `berth` 时 `X-Berth-Client-IP` 最先。
- 遇到位于 Cloudflare 网段的可信一跳（对端本身或链上某一项，无论用关键字还是自定义 CIDR 列出）时停止，访客地址取 Cloudflare 设置、Worker 无法覆盖的 `CF-Connecting-IP`；该跳左边的链是发送方随意写的（任何 Cloudflare 客户的 Worker 都从这些网段连入），不再相信。没有 `CF-Connecting-IP` 时取这一跳本身。只有这样到达访客时才读取 `cloudflare` 位置头，因为看到访客的那一跳是 Cloudflare。`CF-Connecting-IP` 落在 Cloudflare Workers 网段（2a06:98c0::/29，如 `2a06:98c0:3600::103`）时是 Worker 子请求而不是访客：保留该地址，但不读取 `cloudflare` 位置头。
- 忽略 `X-Plausible-IP` 和 `B-Forwarded-For`：Cloudflare 与 nginx 都会原样转发客户端自带的值，它们证明不了什么。
- `vercel`、`cloudfront`、`berth` 的位置头只要对端可信就读取（前提见上文信任边界）。

Cloudflare 之后还有本机 nginx 时要同时列出 `loopback,cloudflare`，否则得到的是 Cloudflare 边缘地址，也不会读取 `cloudflare` 位置头。认证限流（`AUTH_CLIENT_IP_HEADER`）使用同样的 `X-Forwarded-For` 逐跳规则（含 Cloudflare 一跳取 `CF-Connecting-IP`）；设置 `TRUSTED_PROXIES` 后忽略 `TRUST_PROXY`（后者相当于只信任直连对端）。handoff 与 Redis lease 模式在副本之间转发时，以带内部密钥的 `x-evumi-handoff-peer` 传递原始对端，判断始终基于它而不是转发的兄弟副本；客户端自带的该请求头没有密钥，会被忽略。经 Evumi origin gateway（`scripts/berth-gateway.ts`）部署时不要设置 `TRUSTED_PROXIES`：gateway 已重写所有转发和位置请求头，而它经 loopback 转发的一跳不是 Cloudflare，会使 `cloudflare` 位置头被忽略。`/health/ready` 的 `trustedProxies` 给出关键字与自定义条目数（未设置时为 `null`）。

`/health/ready` 的 `geolocationHeaders` 列出已启用的来源；它只说明配置，不证明真实访问已带上位置，仍需按下文用真实访问验收。

## 部署验收

`/health/ready` 的 `geolocation` 字段必须是 `configured` 才表示启用了本地定位。`disabled` 不影响收集/排队，但所有新访问的位置会是未知。部署时还需在容器内对公开的已知 IP 执行一次 `geoLookup` 查询，确认数据库可读；在真实访问后确认国家报表出现已知国家。不要把开启 `TRUST_PROXY` 当作已启用地理定位。

磁盘紧张的 Bun 部署可以使用专用的、仅 app 可写的 MMDB bind mount：仍然通过 `shared:false` 私有映射，避免只读挂载产生的第二份 127 MB 工作副本。容器运行时不要覆盖/截断文件，更新使用新文件校验、原子替换及 app 重建。

缺失的历史位置不能从匿名访客 ID 反推出。若保留双采集源，可用同站点、相同事件名/路径、唯一时间匹配和一致会话序列生成修复清单。内部 `/maintenance/dimensions` 接口只补空位置和经源记录证实的 `Mobile App` 分类，先预览再应用，记录原值，幂等执行；不增加事件、不改访客身份、不覆盖已知位置。没有可靠匹配的数据保留未知。
