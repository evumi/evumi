# GeoIP 接入

参考 [Plausible CE v3.2.1 runtime](https://github.com/plausible/analytics/blob/v3.2.1/config/runtime.exs) 和 [ingestion/geolocation.ex](https://github.com/plausible/analytics/blob/v3.2.1/lib/plausible/ingestion/geolocation.ex)：CE 默认 DB-IP Country，支持 IP_GEOLOCATION_DB 自定义 MMDB，以及 MaxMind GeoLite2-City。Evumi 使用相同的本地数据库方式；DB-IP City Lite 无须 MaxMind 账户，适合先启用城市数据。

本地演示已下载 DB-IP City Lite 2026-10（126,998,165 字节，压缩包 SHA256 c839d407f85a1e0bddba354cef16b2c398182d1c34ed8d985555dce134b36b14）。库在 data/geoip/city.mmdb，被 Git/Docker build context 忽略，通过只读 volume 挂载。配置 GEOIP_DATA_DIR 为宿主目录，IP_GEOLOCATION_DB=/data/geoip/city.mmdb。部署无需联网查询 IP；未配置时保留未知，配置错误会阻止启动，避免默默丢失定位。

读取方式为 Bun mmap + mmdb-lib，无全库复制到 JS 堆；映射页面仍计入容器内存，需实测负载。城市只存国家、地区、城市和四舍五入到 0.1° 的近似中心；国家库不产生城市点。原始 IP 只在接收端参与定位/匿名标识/屏蔽判断，不进入队列、DuckDB 或日志。历史未知位置不会被猜测回填。代理部署需只允许可信反代接入，并正确覆写 X-Forwarded-For。

[DB-IP City Lite](https://db-ip.com/db/download/ip-to-city-lite) 按月更新，CC BY 4.0，定位精度有限。展示地图与位置的页面保留 DB-IP 链接。数据库替换采用下载新文件、校验、原子 rename，再重启 app；不要原地截断正在 mmap 的文件。不自动申请 MaxMind 账号或下载需接受账号条款的库。

Bun 1.3 在 mmap 时需要可写文件描述符。对于只读挂载，启动时复制一份到容器临时目录后私有映射；原始 MMDB 保持只读，额外约 127 MB 临时磁盘，不复制到 JavaScript 堆。不要在进程运行时截断工作文件。
