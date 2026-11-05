# Evumi 侧实施计划

总计划、阶段关口和跨项目验收见 Berth 仓库 `docs/evumi-analytics/PLAN.md`。本文只列 Evumi 仓库内的工作。
每个阶段都要满足 `AGENTS.md` 的检查要求：`bun run check`、相关的 `bun test`；有 UI 改动时，
还要跑 Web 生产构建，并在移动端和桌面端的真实页面上验证。

## P0 契约与技术关口

| 任务 | 产出 |
|---|---|
| 冻结 [report-api-v1.md](report-api-v1.md) 中的比较期字段和卡片响应类型，从 `@evumi/shared` 导出 | 类型 PR |
| Better Auth 1.7.7 原型：多 resource、`private_key_jwt` 加 `jwks_uri`、`referenceId`、按 `software_id` 的 DCR 规则、按 resource 的 TTL | 逐项「支持/采用退路」的结论，写回 [integration-oauth.md](integration-oauth.md#better-auth-能力核验p0-关口) |
| SDK 构建原型：Tailwind `prefix(ev)` 加 `@layer`、portal 容器、`get-nonce` 外置、在 Berth 的 CSP 下渲染一张卡片 | 原型仓库和截图 |
| 体积基线：用现有 `site-screen` 依赖打包，测出首屏体积 | 写回 [sdk.md](sdk.md#包与入口) 的预算表 |
| 一致性夹具骨架：`packages/analytics-host/conformance/*.json` | 夹具格式说明 |

## P1 Report API v1 与 SDK 核心

1. `ReportPrincipal`：`ReportService.prepare` 改为接收主体（这一阶段只实现 `user`），MCP 和现有路由传入 `{kind:"user"}`。
2. `apps/server/src/module/sdk.ts`：`/api/sdk/v1/meta`、`/sites`、`/sites/:id`、`/sites/:id/reports/*`（会话鉴权），
   以及统一的错误格式、限流和 `Evumi-Api-Version` 头。
3. `packages/analytics-react`：客户端工厂、`EvumiProvider`、`ReportState`、第一版卡片、i18n 语言包、样式。
   按 [sdk.md](sdk.md#evumi-的迁移方式) 逐张从 `apps/web` 迁出。
4. `apps/web`：`$domain.tsx` 改为渲染 `<EvumiAnalytics>`。`useEvumiUrlState` 保留现有 URL 形状，
   旧链接仍然可用。非第一版功能通过 `slots` 挂载。
5. 品牌图标和地图资源随包分发。

测试：
- 现有报表测试全部通过；新增 Report API 的路由测试（会话主体、站点隔离、404 语义、限流）。
- SDK 组件测试使用假 `ReportClient`。
- 在一个不依赖 Evumi 全局状态的独立 React 宿主（`examples/minimal-host`，此阶段先用假 HostClient）中渲染。
- 对比迁移前后的截图，同一数据集下的指标数值一致。

## P2 集成 OAuth 与宿主参考实现

1. `instance_identity` 表加 `/.well-known/evumi`。
2. OAuth：SDK resource、`reports:read`、`sites:write`、外部宿主的 DCR 规则、90 天轮换刷新令牌，
   实现方式按 P0 的结论定。
3. `integration_grants`：同意页扩展（团队、站点、预选、scope、可见范围说明），`ReportPrincipal` 的 `grant` 分支，
   `GET /api/sdk/v1/grant`，`GET /sites?domain=` 的匹配规则和 `dataStatus`。
4. 团队设置 → 集成：列表、修改站点、撤销、审计。
5. `packages/analytics-host`：Host Contract 参考实现、Hono/Next/Express 适配器、一致性测试运行器。
6. `examples/minimal-host`：完整跑通从填地址、授权、选站点到展示的流程。

测试：
- 授权码 + PKCE 的完整流程（真实 HTTP）：拒绝、`state` 重放、`iss`、令牌刷新与重放检测、撤销立即生效、
  站点被移出、团队被删除、批准人离开团队、批准人账号被删除。
- MCP 令牌与 SDK 令牌互相拒绝。
- 一致性夹具全部通过。

## P4 受管注册客户端（可与 Berth 的 P3 并行）

1. 读取 `BERTH_ENROLL_URL`。没有这个变量时什么都不做。
2. 生成实例密钥，在 `/.well-known/evumi?enrollment_nonce=` 返回实例证明。
3. 注册任务：就绪后执行一次，此后周期执行；包括退避、错误处理（含 410 时禁用客户端并吊销授权）、
   upsert `oauthClient` 与 `host_enrollments`。
4. 实例管理页显示受管宿主和最近一次注册时间。
5. 更新 `docs/berth-*.md` 和自托管文档：最低版本、升级方式。

测试：
- 用假的 Berth 服务端测试：幂等、并发注册（模拟蓝绿）、密钥轮换、410、预览环境被拒、
  注册失败时就绪检查不受影响。
- 从备份恢复后 `instance_id` 不变。

## P5 站点创建

1. `POST /api/sdk/v1/sites`（需要 `sites:write`，以 `externalRef` 做幂等），处理域名冲突。
2. 同意页的增量授权：追加 `sites:write` 时，必须由 owner/admin 重新确认。
3. `@evumi/tracker` 的轻量声明：框架适配器（Next.js、React）在服务端渲染一个
   `<meta name="evumi-site" content="domain=…; api=…">`，供宿主发现，不影响采集。

测试：
- 只读令牌创建站点返回 403 `insufficient_scope`；`externalRef` 重试不产生重复站点；域名冲突的两种情况。
