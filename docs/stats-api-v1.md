# Stats API v1

2026-10-15。兼容旧版客户端的四个 GET 入口，复用团队 Bearer 密钥、SQLite 持久限流与单写者 DuckDB 查询引擎。当前为开发版；接口接通不代表全部统计口径及真实迁移对账完成。

## 入口

| 请求 | 返回 |
|---|---|
| `/api/v1/stats/realtime/visitors?site_id=example.com` | JSON 整数，最近五分钟的独立访客 |
| `/api/v1/stats/aggregate?site_id=example.com` | `results` 对象，各指标含 `value` |
| `/api/v1/stats/timeseries?site_id=example.com` | `results` 数组，各行含 `date` 与指标；补齐空桶 |
| `/api/v1/stats/breakdown?site_id=example.com&property=visit:source` | `results` 数组，各行含维度与指标 |

在账户菜单创建 API 密钥后，通过 `Authorization: Bearer …` 调用。与 v2 共用每密钥每小时 600 请求额度；过期、撤销、角色降级、移出团队及站点范围都会重新检查。Cookie 不能代替密钥。响应为 JSON、`Cache-Control: no-store`，附限流响应头。错误以对应 HTTP 状态和 `{ "error": "…" }` 返回。

```sh
curl --get http://localhost:18087/api/v1/stats/aggregate \
  --header "Authorization: Bearer $EVUMI_STATS_KEY" \
  --data-urlencode 'site_id=demo.evumi.test' \
  --data-urlencode 'period=custom' \
  --data-urlencode 'date=2026-10-01,2026-10-14' \
  --data-urlencode 'metrics=visitors,pageviews,bounce_rate' \
  --data-urlencode 'compare=previous_period'
```

## 参数与行为

- `period`：day、7d、30d、month、6mo、12mo、custom；默认 30d。`date` 默认站点时区的今天，支持 `YYYY-MM-DD`；custom 必须为两端包含的 `start,end`。7d/30d 排除参考日期当天，6mo/12mo 为此前完整月份，day 是完整日历日。日期切换使用站点时区，包含 DST 的 23/25 小时日。
- `metrics`：visitors、visits、pageviews、events、bounce_rate、visit_duration、views_per_visit、conversion_rate、time_on_page；默认 visitors。按 CE 的指标组合限制校验，非法组合返回 400。
- 汇总支持 `compare=previous_period`，返回 `comparison_value` 与 `change`。当前月的比较范围只取已过的日历天数；bounce_rate 的 change 为百分点差，conversion_rate 为一位小数的百分点差，计数是百分比变化。旧值为零时处理为 100/0，未知仍为 null。
- 时间序列默认 day → hour、6mo/12mo → month，其余 → day；显式 interval 支持 day、month，以及旧别名 date。缺访客桶为零，未知时长为 null。转化率使用该桶的访客分母。
- 排行默认 limit=100、page=1，limit 最大 1000，总 offset 最大 1,000,000。browser_version/os_version 会同时返回 browser/os。排除未知国家、城市及空 UTM 等 CE 默认不展示项。自定义属性去掉 `event:props:` 前缀；来源空值使用 `(Direct / None)`。支持经校验的 JSON `order_by`；仅 time_on_page 时默认按访客排序。
- `filters` 支持 `==`、`!=`、`|` 多值、`;` AND、`*` 通配符及 `\|` 字面竖线。目标必须全部已经配置。按文档拒绝目标不等、多个排除值、通配符与列表混用。非法过滤不被静默忽略，返回 400，避免错误扩大查询范围。字段与值全部经白名单/参数化处理。
- `with_imported=true` 复用历史覆盖计划；默认 false。兼容聚合合并后再排序、分页。不支持的历史组合附 `warning`；缺失指标为 null。CE 原始迁入事件属于原始数据，不由该开关排除。

## 源码与文档差异

参考 [官方 v1 文档](https://plausible.io/docs/stats-api-v1) 和固定版本 [CE v3.2.1 控制器](https://github.com/plausible/analytics/blob/v3.2.1/lib/plausible_web/controllers/api/external_stats_controller.ex)、[旧版查询构造](https://github.com/plausible/analytics/blob/v3.2.1/lib/plausible/stats/legacy/legacy_query_builder.ex)、[返回格式](https://github.com/plausible/analytics/blob/v3.2.1/lib/plausible/stats/breakdown.ex)。

官方文档将实时访客描述为近五分钟触发 pageview；[CE 当前实现](https://github.com/plausible/analytics/blob/v3.2.1/lib/plausible/stats/current_visitors.ex) 统计所有非 engagement 事件。本实现按后者，包含只触发自定义事件的访客。day 时间序列默认小时也按 CE 源码。未复制旧解析器静默丢弃非法谓词的行为；本实现明确返回 400。

## 仍需对账

- 旧 tracker/CE 的 legacy_time_on_page_cutoff 与页面跳转时长回退尚未接入。现有 engagement 指标已修正为只以有 engagement 上报的会话作分母，无上报返回 null，不能伪装为完整旧数据时长。
- 页面筛选和页面排行的跳出率已按入口会话计算，访客、访问次数与浏览量仍按页面命中统计。跨日期会话、按小时分桶、页面维度下其他会话指标与旧版 session 总计细节仍需扩展差异样本。
- 原始分类器、历史城市/版本、历史分组转化率和通配历史覆盖等，仍受 [Stats v2 边界](stats-api.md) 约束。无法回答的历史值明确缺失，不从日汇总重建虚假事件。
- 仅承诺本文列出的四类接口及参数，Sites API、收入、分群与其他公开接口仍在完整 V1 计划内，不能以本阶段替代整个兼容目标。
- 尚未用真实生产 Plausible 实例逐项比较响应，也未完成长期负载和生产切换验收。

## 验证

真实 DuckDB 测试覆盖汇总/比较、站点隔离、转义/通配与错误拒绝、日/月/小时桶、分组转换率、分页/版本上下文、DST、实时过期、历史合并/撤销与缺失指标。部署 HTTP 检查另外覆盖 JSON 头、四入口、Bearer 与 Cookie 区别、范围/重复参数/撤销。结果记录在 `docs/progress.md`。

### 页面跳出率补充（2026-10-15）

对照 CE v3.2.1 的 [v2 回归样本](https://github.com/plausible/analytics/blob/v3.2.1/test/plausible_web/controllers/api/external_stats_controller/query_test.exs) 和 [查询优化器](https://github.com/plausible/analytics/blob/v3.2.1/lib/plausible/stats/query_optimizer.ex)：`/ignore → /target` 不计入 `/target` 的入口跳出率分母，但仍计入该页面的访客和浏览量；`/target` 的单页会话计为跳出。此规则同时用于 v1、v2、概览/趋势和页面明细。

CSV 页面表不含入口跳出数据时，仅连接同一导入批次、相同完整日期覆盖的入口页汇总；入口数据缺失或覆盖不同返回 null，不借用其他批次或把未知算成零。没有入口但有浏览量的页面返回 0。复杂逻辑采用一致的入口条件解释，尚未宣称复制所有旧解析器行为。
