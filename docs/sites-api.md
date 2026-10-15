# Sites API 初版

基线：[Plausible Sites API](https://plausible.io/docs/sites-api)，核对 CE v3.2.1 的 external_sites_controller_test。当前实现为兼容子集，不是完整 Sites API 替代。

账户菜单 → API 密钥 → 创建密钥，可选择 Stats（默认只读）或 Sites（管理与统计）。只有团队所有者/管理员能创建管理密钥；降级后管理密钥立即失效。旧键迁移后仍为 Stats，不扩大权限。凭证仅保存哈希、生成后只显示一次，沿用站点范围、过期/撤销和每小时 600 次持久限流。

请求使用 `Authorization: Bearer YOUR_API_KEY`；不接受 URL 密钥或登录 Cookie 代替。所有对象必须属于密钥团队及站点范围。所有读接口也允许 Stats 密钥；写接口要求 Sites 密钥。创建站点还要求全团队范围。删除目标或隐藏属性要求当前所有者，管理员不能绕过网页的删除限制。

| 路径 | 方法 | 行为 |
| --- | --- | --- |
| `/api/v1/sites` | GET / POST | 列表 / 创建站点 |
| `/api/v1/sites/teams` | GET | 密钥所属团队 |
| `/api/v1/sites/:site_id` | GET / PUT | 域名、时区、可用属性 / 更新域名与时区 |
| `/api/v1/sites/goals` | GET / PUT | 列出 / 幂等创建目标 |
| `/api/v1/sites/goals/:goal_id` | DELETE | 删除目标（所有者） |
| `/api/v1/sites/custom-props` | GET / PUT | 列出 / 添加并启用属性 |
| `/api/v1/sites/custom-props/:property` | DELETE | 隐藏属性，保留历史值（所有者） |
| `/api/v1/sites/guests` | GET | 现有已接受站点 Guest |

`site_id` 使用站点域名。列表使用 `limit`（1–100，默认 100）、`after` 或 `before`；游标取自响应 `meta`，绑定密钥、资源、范围和页大小，不可跨资源复用。不支持同时传入前后游标。

```sh
curl https://stats.example.com/api/v1/sites \
  -H 'Authorization: Bearer YOUR_API_KEY'

curl -X POST https://stats.example.com/api/v1/sites \
  -H 'Authorization: Bearer YOUR_API_KEY' \
  -H 'Content-Type: application/json' \
  -d '{"domain":"example.com","timezone":"Asia/Shanghai"}'

curl -X PUT https://stats.example.com/api/v1/sites/goals \
  -H 'Authorization: Bearer YOUR_API_KEY' \
  -H 'Content-Type: application/json' \
  -d '{"site_id":"example.com","goal_type":"event","event_name":"Signup","custom_props":{"plan":"pro"}}'
```

目标使用 `goal_type`、`event_name` 或 `page_path`、可选 `display_name` 与 `custom_props`。相同规范化规则返回已有目标，不重复创建；对应网页目标即时可见。目标 ID 为 Evumi 的不透明字符串，不能假设是 CE 整数。分页顺序为稳定 ID，不保证与 CE 创建顺序相同。

属性使用 `{site_id,property}`。删除 URL 的属性名需 URL 编码；空格、百分号和斜杠支持。Evumi 默认展示观察到的属性，因此读列表是观察属性与已注册属性的并集，排除已隐藏项；这是 Evumi 行为，不是严格的 CE 显式注册语义。网页启用/隐藏和 API 操作共用设置。域名变更保留旧采集别名，避免历史脚本立刻停止接收。

未完成：共享链接、邀请新增/撤销、删除站点返回明确 501；请求设置 `tracker_script_configuration` 返回 422，读取站点也尚未提供其结构。完整角色/共享/邀请/站点生命周期及兼容对账仍属于 V1 待办。无效 JSON 返回 400，未知字段不静默忽略。
