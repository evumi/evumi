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

## 部署验收

`/health/ready` 的 `geolocation` 字段必须是 `configured` 才表示启用了本地定位。`disabled` 不影响收集/排队，但所有新访问的位置会是未知。部署时还需在容器内对公开的已知 IP 执行一次 `geoLookup` 查询，确认数据库可读；在真实访问后确认国家报表出现已知国家。不要把开启 `TRUST_PROXY` 当作已启用地理定位。

磁盘紧张的 Bun 部署可以使用专用的、仅 app 可写的 MMDB bind mount：仍然通过 `shared:false` 私有映射，避免只读挂载产生的第二份 127 MB 工作副本。容器运行时不要覆盖/截断文件，更新使用新文件校验、原子替换及 app 重建。

缺失的历史位置不能从匿名访客 ID 反推出。若保留双采集源，可用同站点、相同事件名/路径、唯一时间匹配和一致会话序列生成修复清单。内部 `/maintenance/dimensions` 接口只补空位置和经源记录证实的 `Mobile App` 分类，先预览再应用，记录原值，幂等执行；不增加事件、不改访客身份、不覆盖已知位置。没有可靠匹配的数据保留未知。

## S3 缓存与跨节点迁移

v0.2.31 支持在 app 启动时从绑定 S3 恢复 GeoIP，避免本地 GeoIP 卷将服务固定到旧节点。配置 `EVUMI_GEOIP_OBJECT_KEY`（相对于 `EVUMI_S3_PREFIX`）、`EVUMI_GEOIP_SHA256` 和可写的临时 `IP_GEOLOCATION_DB` 路径。每个副本校验下载结果，失败不会接受流量。已有本地卷配置不变。操作和验证步骤见[在线迁移文档](online-storage-migration.md#不依赖本地卷的-geoip)。
