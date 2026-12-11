# Umami 历史导入

入口为站点设置 → 历史导入 → Umami。上传一个网站的 Umami **事件导出**（CSV、CSV.gz，或包含 CSV 的 ZIP），校验后预览，再发布到历史报表；可随时撤销。发布、冲突检查、报表合并和撤销与 [Plausible CSV 导入](plausible-imports.md) 是同一条链路。

尚未用真实的 Umami Cloud 导出文件或真实 Umami 数据库验证；格式依据见下文「格式依据」，测试使用按该格式构造的合成数据。

## 接受的文件

每行一个页面浏览或自定义事件，会话字段重复出现在每一行。这是 Umami Cloud 的 `website_event` 表（ClickHouse）的结构，也是下文自托管查询的输出。

| 列 | 说明 |
| --- | --- |
| `session_id`、`created_at`、`event_type`、`url_path` | 必需。`event_type` 1 为页面浏览，2 为自定义事件；其余类型（链接、像素、性能）跳过并计数 |
| `visit_id` | 可选。缺失时，同一会话在同一个 UTC 小时内计为一次访问（Umami 自己回填旧数据时用的规则） |
| `website_id` | 可选。文件中出现多个网站时拒绝导入 |
| `hostname`、`url_query`、`referrer_domain`、`referrer_path`、`utm_*`、`event_name` | 可选 |
| `browser`、`os`、`device`、`country`、`region`、`city` | 可选 |

其他列（`event_id`、`page_title`、`screen`、`language`、点击 ID、性能指标、`distinct_id`、`tag` 等）忽略。`created_at` 按 UTC 读取，格式为 `YYYY-MM-DD HH:MM:SS`，也接受小数秒、`T` 分隔符、`Z` 或数字偏移（PostgreSQL 的 `timestamptz` 输出）。ZIP 中没有上述必需列的 CSV（例如 `event_data`）会被忽略并在预览中列出。

Umami 界面右上角的下载按钮（`download.zip`，含 `pages.csv`、`referrers.csv` 等）是所选时间段的合计，没有按天的数据，不能用于导入。

## 导出

**Umami Cloud**：Settings → Data → Export，选择网站；完成后下载链接会发到邮箱。直接上传下载到的 `.csv.gz`。

**自托管 PostgreSQL（v2.9 及以后、v3）**：把 `<WEBSITE-ID>` 换成网站 ID（网站设置页可见）。

```sh
psql "$UMAMI_DATABASE_URL" -c "\copy (SELECT e.website_id, e.session_id, e.visit_id, e.hostname, s.browser, s.os, s.device, s.country, s.region, s.city, e.url_path, e.url_query, e.utm_source, e.utm_medium, e.utm_campaign, e.utm_content, e.utm_term, e.referrer_path, e.referrer_domain, e.event_type, e.event_name, to_char(e.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS') AS created_at FROM website_event e JOIN session s ON s.session_id = e.session_id WHERE e.website_id = '<WEBSITE-ID>' ORDER BY e.created_at) TO STDOUT WITH (FORMAT csv, HEADER true)" | gzip > umami-events.csv.gz
```

**自托管 MySQL（v2）**：

```sh
mysql --batch --raw --skip-column-names -h HOST -u USER -p DATABASE > umami-events.csv <<'SQL'
SET time_zone = '+00:00';
SELECT 'website_id,session_id,visit_id,hostname,browser,os,device,country,region,city,url_path,url_query,utm_source,utm_medium,utm_campaign,utm_content,utm_term,referrer_path,referrer_domain,event_type,event_name,created_at';
SELECT CONCAT_WS(',', e.website_id, e.session_id, e.visit_id,
  CONCAT('"', REPLACE(IFNULL(e.hostname, ''), '"', '""'), '"'),
  CONCAT('"', REPLACE(IFNULL(s.browser, ''), '"', '""'), '"'),
  CONCAT('"', REPLACE(IFNULL(s.os, ''), '"', '""'), '"'),
  CONCAT('"', REPLACE(IFNULL(s.device, ''), '"', '""'), '"'),
  CONCAT('"', REPLACE(IFNULL(s.country, ''), '"', '""'), '"'),
  CONCAT('"', REPLACE(IFNULL(s.region, ''), '"', '""'), '"'),
  CONCAT('"', REPLACE(IFNULL(s.city, ''), '"', '""'), '"'),
  CONCAT('"', REPLACE(IFNULL(e.url_path, ''), '"', '""'), '"'),
  CONCAT('"', REPLACE(IFNULL(e.url_query, ''), '"', '""'), '"'),
  CONCAT('"', REPLACE(IFNULL(e.utm_source, ''), '"', '""'), '"'),
  CONCAT('"', REPLACE(IFNULL(e.utm_medium, ''), '"', '""'), '"'),
  CONCAT('"', REPLACE(IFNULL(e.utm_campaign, ''), '"', '""'), '"'),
  CONCAT('"', REPLACE(IFNULL(e.utm_content, ''), '"', '""'), '"'),
  CONCAT('"', REPLACE(IFNULL(e.utm_term, ''), '"', '""'), '"'),
  CONCAT('"', REPLACE(IFNULL(e.referrer_path, ''), '"', '""'), '"'),
  CONCAT('"', REPLACE(IFNULL(e.referrer_domain, ''), '"', '""'), '"'),
  e.event_type,
  CONCAT('"', REPLACE(IFNULL(e.event_name, ''), '"', '""'), '"'),
  IFNULL(DATE_FORMAT(e.created_at, '%Y-%m-%d %H:%i:%s'), ''))
FROM website_event e JOIN session s ON s.session_id = e.session_id
WHERE e.website_id = '<WEBSITE-ID>'
ORDER BY e.created_at;
SQL
```

较早的版本若缺少某些列（`visit_id`、`hostname`、`utm_*`、`region`），从查询中删掉即可；只有四个必需列不可省略。两条查询只读，未在真实数据库上运行过。

## 为什么是按天汇总

Umami 的数据是事件级的，但导入后进入的是与 Plausible CSV、GA4 相同的十张按天汇总表。事件级入库只有 CE 迁移一条路径，它绑定 CE 的迁移包、会话表完整性校验和配置迁移，不能安全地套用到 Umami。按天汇总复用现有的暂存、对账、预览、发布和撤销，不增加新的存储面。代价与其他汇总导入相同：历史部分不参与漏斗、留存、路径探索、会话明细和实时统计。

转换在 analytics 进程内完成，不经过 DuckDB：第一遍把事件按「导入时区的日历日」写入 analytics 数据目录下的临时文件，第二遍逐日汇总并以有界分块写入暂存表，内存以单日事件量为界。临时文件在导入结束或失败后删除。重试时清空已暂存的行并从头处理。

## 口径

- 访客 = 当天不同的 `session_id`；访问 = 不同的 `visit_id`。与 Umami 一致：访问至少有一次页面浏览；只有一次页面浏览且没有自定义事件的访问计为跳出；访问时长为访问内首末事件的间隔。
- 天按所选报表时区划分。跨零点的访问在两天各计一次（Umami 自己的按天图表也是如此），第二天的来源取当天第一条页面浏览。
- 来源取访问的第一条页面浏览：`utm_source`，其次 URL 中的 `source`/`ref` 参数，其次外部引荐域名（去掉 `www.`）；引荐域名等于事件的 `hostname` 或站点自己的域名时视为直接访问。渠道由来源和 `utm_medium` 按现有规则推算。`utm_*` 列为空时从 `url_query` 解析。
- 入口/出口页为访问的首末页面浏览；路径做一次 URL 解码，与原生采集一致。
- 各分组的访客数是分组内去重，跨分组或跨日期不能相加。

| Umami | 导入后 |
| --- | --- |
| `chrome`、`crios` | Chrome |
| `safari`、`ios` | Safari |
| `firefox`、`fxios` | Firefox |
| `edge`、`edge-chromium`、`edge-ios` | Edge |
| `samsung` / `yandexbrowser` / `miui` | Samsung Internet / Yandex / MIUI Browser |
| `chromium-webview`、`ios-webview` | Mobile App |
| `Mac OS` / `Android OS` / `Windows 10` | macOS / Android / Windows（版本 10） |
| `desktop`、`laptop` / `mobile` / `tablet` | Desktop / Mobile / Tablet |

未列出的值原样保留。

## 无法导入或有差异的数据

- **自定义事件属性（`event_data`）、收入（`revenue`）、会话属性、页面标题、屏幕、语言**：汇总表没有对应字段，不导入。自定义事件只有名称、次数和访客数。
- **地区**保留 Umami 的 ISO 3166-2 代码（如 `US-CA`），原生采集保存的是名称，两者在地区排行中不会合并成同一行。国家与城市名称可合并。
- **浏览器版本**不可用；系统版本只有 Windows。Umami 的 `Windows 10` 实际包含 Windows 11。
- **滚动深度、页面停留时间**不可用，显示为缺失而不是 0。
- Umami 的 `laptop` 归入 Desktop。

## 日期范围与冲突

可选填开始、结束日期。无论是否填写：

- 不导入尚未结束的当天；
- 若本站在导出覆盖的日期内已有自行采集的事件，导入截止到第一条事件的前一天（已有原始数据优先，见 [v1-plan](v1-plan.md) 第 8 节）。

预览会列出实际导入的日期范围和各类被跳过的行数。与已发布的其他导入日期重叠时不能发布，需移除后用日期范围重新上传。同一份导出重复发布会被识别为重复包。

## 限制

| 边界 | 限制 |
| --- | ---: |
| 上传大小 | 512 MiB |
| 解压后 CSV | 4 GiB |
| 事件行数 | 3000 万 |
| 单日事件数 | 20 万 |
| 生成的汇总行 | 1000 万 |
| 无法解析的行 | 超过 1000 行且超过 1% 时导入失败；否则跳过并计数 |

临时文件大小与解压后的 CSV 相当，需要 analytics 数据目录有足够空间。

## 格式依据

- Umami Cloud 导出说明（gzip 压缩的 CSV，按网站导出；未列出列名）：https://docs.umami.is/docs/cloud/export-data
- Cloud 的 `website_event` 表结构（会话列与事件同表）：https://github.com/umami-software/umami/blob/master/db/clickhouse/schema.sql
- 自托管表结构 `website_event`、`session`、`event_data`、`revenue`（v3）：https://github.com/umami-software/umami/blob/master/prisma/schema.prisma ；v2：https://github.com/umami-software/umami/blob/v2.20.2/db/postgresql/schema.prisma 、https://github.com/umami-software/umami/blob/v2.20.2/db/mysql/schema.prisma
- 事件类型、浏览器与系统名称：https://github.com/umami-software/umami/blob/master/src/lib/constants.ts ；设备与地区代码的写入方式：https://github.com/umami-software/umami/blob/master/src/lib/detect.ts
- 访客、访问、跳出和时长的定义：https://github.com/umami-software/umami/blob/master/src/queries/sql/getWebsiteStats.ts
- `visit_id` 的回填规则（同一会话、同一小时）：https://github.com/umami-software/umami/blob/master/prisma/migrations/05_add_visit_id/migration.sql
- 界面下载按钮导出的合计文件：https://github.com/umami-software/umami/blob/master/src/app/api/websites/%5BwebsiteId%5D/export/route.ts
- 两个独立实现按同样的列读取 Cloud 导出：https://github.com/rybbit-io/rybbit/blob/master/server/src/services/import/mappers/umami.ts 、https://github.com/Openpanel-dev/openpanel/blob/main/packages/core/src/modules/import/src/providers/umami.ts
