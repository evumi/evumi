# Evumi 实施进度

本文概述 Evumi 当前已实现的核心能力与仍待完成的 V1 生产验收门槛。逐版本发布记录见 [CHANGELOG.md](../CHANGELOG.md)；服务端模块与架构边界见 [server-architecture.md](server-architecture.md) 与根目录 [AGENTS.md](../AGENTS.md)。

## 已实现的核心能力

- **采集与隐私**：Plausible 兼容 `/api/event` 与固定校验版 v3.2.1 追踪脚本、无 Cookie 默认识别与可选浏览器匿名 ID、已知机器人/AI 爬虫独立诊断队列、垃圾来源/IP/CIDR/国家/数据中心网络屏蔽、FIFO 顺序账本与事务幂等。
- **分析报表与探索**：概览趋势与同期对比（含按星期对齐）、来源/渠道（含 `AI Assistants`）/UTM、页面（含停留时长与滚动深度）/入口/出口、世界地图与国家/地区/城市下钻、浏览器/版本/系统/设备、实时访客与明细页、保存的分群（Segments）与图表批注（Annotations）、路径探索（Explore）。
- **收入分析、漏斗与群组留存**：币种化收入目标与多币种汇率换算、来源/页面/漏斗收入归因、单会话与跨会话（`crossSession`）转化漏斗、日/周/月留存群组热力图（Cohort Retention）。
- **分享、多站汇总与嵌入式 SDK**：多链接公开分享（密码保护、锁定周期、锁定分群快照、Iframe 嵌入）、站点广场（`/sites`）、团队多站点汇总（`/$teamSlug/rollup`）、`@evumi/tracker`（React / Next.js / TanStack / Vue / Electron / Web Vitals / Server SDK）及 `@evumi/analytics-react`。
- **数据生命周期与导入**：站点删除与全量 DuckDB 清理、定时数据保留策略、Plausible 标准 10 表 ZIP/CSV 导出与原始事件导出；Plausible CSV/ZIP 导入、GA4 导入工作流、Plausible CE 快照迁移。
- **API、MCP 与通知**：Stats API v1 / v2、Sites API、Streamable HTTP MCP（Better Auth 浏览器 OAuth + 显式站点授权 + 留存与卡片查询工具）、多渠道定时/告警通知（Email via Resend/SMTP、Slack、Discord、Telegram、飞书、Bark、Honk、Webhook，支持月报调度）。
- **部署与扩展架构**：单节点本地卷、`EVUMI_HANDOFF=1` 单写平滑交接、多节点 Redis 租约 + S3/R2 DuckDB 扩展 + Litestream 控制库复制、原生在线迁移。

## 待完成的 V1 验收门槛

- 完整 24 小时持续负载测试与多租户高基数容量边界验收。
- 与真实生产 Plausible 实例的指标口径逐项对账、真实 Google OAuth / GA4 / Search Console 端到端对账，以及完整 CE 迁移实测验收。
- 自动化一致性备份与灾难恢复工具验收。
