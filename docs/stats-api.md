# Stats API v2 开发版

2026-10-15。协议参考 [Plausible Stats API](https://plausible.io/docs/stats-api)、[查询解析器](https://github.com/plausible/analytics/blob/master/lib/plausible/stats/api_query_parser.ex) 与 [日历区间源码](https://github.com/plausible/analytics/blob/master/lib/plausible/stats/query_period.ex)。这是公开 API 的首个可运行阶段，**不代表完整 Plausible API 兼容已验收**。

## 使用

账户菜单 → API 密钥。密钥绑定创建时的团队；owner/admin/editor 可创建，viewer/guest 不可创建。可选择整个团队（含未来加入的站点），或限定已有站点。完整密钥只显示一次；列表仅保留前缀，服务端只存 SHA-256。有效期、撤销、成员移除或角色降级都会在下一次请求检查。管理员可查看/撤销团队密钥，其他成员仅管理自己的密钥。

```sh
curl --request POST http://localhost:18087/api/v2/query \
  --header "Authorization: Bearer $EVUMI_STATS_KEY" \
  --header 'Content-Type: application/json' \
  --data '{"site_id":"demo.evumi.test","metrics":["visitors","pageviews"],"date_range":"7d"}'
```

使用独立 Bearer 凭证，网页登录 cookie 不能代替密钥。每个密钥每小时 600 请求，计数持久化到 SQLite，超限返回 429 和 Retry-After。响应禁止缓存。未授权站点统一返回 404，不泄漏其他团队域名。SQL、文件路径、目标定义均不能由公开调用方注入；目标规则来自控制面。

## 当前实现

- POST `/api/v2/query`：必填 `site_id`、`metrics`、`date_range`，可选 `dimensions`、`filters`、`order_by`、`include`、`pagination`。
- 访客、会话、PV、事件、跳出率、访问时长、每次访问页数、百分比、目标转化率和分组转化率；页面滚动与停留时间读取已采集的 engagement；停留时间分母仅计有 engagement 上报的会话，没有上报返回 null。
- 页面跳出率以入口会话为分母，页面筛选/排行不缩减访客、访问次数或浏览量；历史页表只与同批次、同覆盖的入口页表合并跳出指标，缺失保持 null。
- 页面、主机名、目标、自定义属性、来源、渠道、UTM、设备、浏览器/系统及版本、国家/地区/城市及名称、时间桶。`event:name` 和 `time:minute` 亦可用。尚未收集到的版本/地理信息保持未知，不能反推或补造历史数据。
- 精确、反向、包含、RE2 正则、多值、大小写选项、and/or/not，以及同会话 has_done/has_not_done。过滤树最多 100 节点、8 层，每个叶子最多 100 值。
- 最多 9 个维度、10,000 行/页、offset 不超过 1,000,000；总行数、稳定排序、稀疏时间桶及可选完整时间标签。时间标签超过 10,000 时要求更粗粒度。
- 日期以站点时区处理。自定义日期两端包含；7/28/30/91 天排除今天，6/12 月取此前完整月份。day 截止请求时刻，month/year 是完整当前日历月/年。all 从当前站点首条事件或已发布历史开始。DST 按真实 23/25 小时日历日。
- `include.imports` 默认 false。启用后按既有历史覆盖规则，将兼容 CSV/GA4 汇总在 DuckDB 内与原始数据相加，再排序分页；缺失指标返回 null。跨不兼容维度、逻辑/行为/正则筛选、小时/分钟或部分日历日会排除相应历史，并附覆盖原因。CE 原始迁入事件视为原始数据，不由此开关排除。

## 保存的分群（segment）

在 `filters` 顶层加入 `["is", "segment", ["<segmentId>"]]` 即可应用看板中保存的分群：任何能访问该站点的密钥都可使用站点分群，个人分群只对其创建者自己的密钥可见。app 在校验 Stats 查询之前按密钥范围解析站点、检查分群属于该站点且对密钥创建者可见，再把分群保存的看板筛选转换为 Stats 叶子筛选，与其他筛选以 AND 组合后交给 analytics 进程。每个分群筛选只接受一个 ID；放在 `and`/`or`/`not`/行为节点内返回 400；未知、已删除或不可见的分群返回 404，不会静默返回未筛选数据。编辑分群后，所有使用它的查询都会使用新条件。

看板筛选到 Stats 维度的转换：`page`→`event:page`、`entry_page`/`exit_page`→`visit:*`、`hostname`→`event:hostname`、`event`→`event:name`、来源/渠道/UTM/设备/浏览器/系统/国家/地区→对应 `visit:*`、`city`→`visit:city_name`、`prop:X`→`event:props:X`、目标 ID→`event:goal` 的目标名称；`does_not_contain`→`contains_not`；`is_set`/`is_not_set` 分别转为不等于/等于缺失值（属性为 `(none)`，其他为空字符串）；来源空值对应 `Direct / None`。目标已删除时返回 404，提示编辑分群。

所有分析 SQL 仍由单一 analytics 进程在全局串行闸门与超时限制内执行，app 不打开 DuckDB。

## 仍需补齐的兼容项

- Sites API 首阶段已接通，新增独立管理密钥类型；旧键仍为 Stats。未完成的管理接口和角色边界见 [Sites API](sites-api.md)。Stats v1 四类 GET 入口已接通，兼容和对账边界见 [Stats v1](stats-api-v1.md)。
- 收入目标的币种配置与换算。收入 metrics 目前返回 null 和 metric_warnings，不能用于收入报表替换。
- 完整通配符操作及未公开参数兼容。分群筛选目前每个只接受一个 ID，且只能位于顶层（Plausible 允许多个 ID 以 OR 组合）。
- 历史目标维度、历史分组转化率，以及历史城市 ID/版本维度的完整映射。历史分组转化率目前显式 null 并返回原因；分子/分母覆盖不同也返回 null。
- 固定 UA/source/channel 分类口径、旧 tracker 的页面停留回退口径、OR/NOT/行为节点中的目标转化率（当前返回 400，目标与其他条件以 AND 组合可用）、跨会话/时区边界完整对账。当前分类器仍是保守实现，不宣称数值与 Plausible 完全相同。
- 大规模多维查询和 24 小时压力/故障验收。当前的资源限制是实现约束，不是生产容量承诺。

## 验证边界

真实 DuckDB 单元样本覆盖多维去重、Boolean/RE2/行为筛选、参数注入、属性目标、滚动目标、重复显示名称、分母、分页、时间/DST、CSV 合并及撤销、缺失指标、地域 ID。权限测试覆盖团队/站点、角色变化、过期/撤销、600 次限额。HTTP 与实际页面的结果记录在 `docs/progress.md`，不以构建成功代替浏览器和迁移对账。
