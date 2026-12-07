# Evumi 动物标志

2026-10-15，按用户要求为 Evumi 增加动物标志。使用内置 imagegen 生成透明背景水獭头像，随后仅使用 ImageMagick 转码、缩小并封装 ICO。原始图保存在本目录，界面资源位于 apps/web/public。当前交付为 PNG 与多尺寸 ICO，不是手工矢量稿。

全局顶栏、登录与注册统一使用 EvumiBrand；图标为装饰，链接保留可访问名称。亮暗色使用同一个透明图标，不添加卡片、投影或背景色块。手机上缩小团队选择器，避免新增标志挤出导航。

尺寸：品牌 PNG 128、favicon PNG 64、ICO 16/32/48/64、Apple touch 180、Web App manifest 192/512。没有配置 service worker，manifest 不代表支持离线分析。

## Open Graph / GitHub Social Preview

`social-preview.png`（同时同步到 `apps/web/public/og-image.png`）尺寸为 `1280 × 640`，适配 GitHub Social Preview、`og:image` 与 Twitter/X `summary_large_image`。源文件为同目录的 `social-preview.html`，可通过无头 Chromium 以 2× DPI 渲染后 Lanczos 缩放到 `1280 × 640` 重新生成。

生成提示词：

> Use case: logo-brand. Asset type: production app icon and browser favicon for Evumi, a lightweight privacy-focused web analytics product. Create ONE standalone memorable minimalist otter head symbol, front-facing, confident and friendly. Flat vector-style geometric silhouette, bold rounded contours, compact wide cheeks, small round ears, cream-colored muzzle, tiny indigo nose and two simple eyes. Deep indigo #5145CD main body with warm off-white #FFF8EF face. Simple chunky shapes that remain recognizable at 16px; no whiskers or fine lines. Centered, square composition, animal silhouette fills about 88% of the canvas with transparent margin. Transparent background outside the head. Clean precise edges. No text, no letters, no charts, no badge container, no gradient, no shadow, no 3D, no photographic texture, no multiple options. An original Evumi otter identity, not a copy of any existing mascot.
