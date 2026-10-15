# Google 授权与 SEO

一次 Google OAuth Web 应用授权请求 analytics.readonly 与 webmasters.readonly，可复用为 GA4 导入和 Search Console 连接的基础。当前实现 Search Console；GA4 导入任务尚未完成。

管理员配置 GOOGLE_CLIENT_ID、GOOGLE_CLIENT_SECRET、TOKEN_ENCRYPTION_KEY（32 字节随机值的 Base64），启用 Search Console API。回调地址严格为 APP_URL + /api/integrations/google/callback，本地为 http://localhost:18087/api/integrations/google/callback。密钥不写进源码、截图、队列或浏览器存储。

“更多 → SEO”或“站点设置 → 集成”：连接 Google → 同意只读权限 → 选择匹配本站域名的已验证 Search Console 资源 → 保存。连接和资源选择需要团队管理员，报表读取遵循站点访问权限。OAuth state 绑定用户和站点、10分钟过期、一次性消费，并使用 PKCE；凭据用 AES-256-GCM 加密且绑定 siteId。刷新请求按站点合并。断开连接仅删除本站凭据，不撤销该 Google 应用在其他站点的授权。

SEO 展示总点击/曝光/CTR/排名、点击趋势、关键词/页面/国家/设备维度、搜索与分页。日期遵循 Search Console 的 America/Los_Angeles，查询 finalized web 数据，每页50条、5分钟有界缓存。Google 会省略匿名搜索词，仅保证返回热门数据；明细不保证与总数相等。统计站点的访问过滤器不应用到 Google 的独立数据集。

目前本地实例未配置 Google 应用凭据，显示真实连接空态；模拟 Google 响应的授权/加密/权限测试不能替代真实 Google 浏览器授权和数据对账。配置后需继续验证成功、拒绝、过期、撤销、token 刷新和真实数据。

参考：[Google OAuth](https://developers.google.com/identity/protocols/oauth2/web-server)、[Search Analytics query](https://developers.google.com/webmaster-tools/v1/searchanalytics/query)。
