# Evumi 版本与发布

Evumi 使用私有仓库 `evumi/evumi`，Docker 镜像位于 `ghcr.io/evumi/evumi`，SDK 为 GitHub Packages 中的 `@evumi/tracker`。仓库、镜像与 SDK 保持私有。代码提交、版本发布和实际部署分别验证；CI 文件存在不代表发布成功。

## 普通提交

`Unit tests` 在分支推送和 PR 时运行冻结依赖安装与 `bun run test`，不进行类型检查、构建、打包或发布。需独立环境的 Redis / HTTP / PG / ClickHouse 专项可能跳过，不能把跳过项算作通过。

## 版本标签

应用根 `package.json` 和 `packages/tracker/package.json` 使用同一个版本号。发布前更新两处版本、锁文件以及根 [CHANGELOG.md](../CHANGELOG.md) 中对应的 `## [版本] - YYYY-MM-DD` 条目。页面 footer 自动读取根版本号，链接到对应 GitHub Release，不需要手工更新 UI。

将改动合入 `main` 后推送 `v` 开头的版本标签，例如：

```sh
git tag -a v0.1.0 -m 'Evumi v0.1.0'
git push origin v0.1.0
```

`Release Evumi` 仅由 `v*` 标签触发，依次：

1. 校验标签属于 main、应用 / tracker 版本相同、变更日志存在。
2. 运行类型检查、单测、生产构建、SDK 包内容 / 子入口 / SSR / SHA 验证。
3. 创建草稿 Release；构建 Linux amd64、arm64 镜像并推送版本 tag。
4. 发布 GitHub Packages restricted tracker 包，并比对 registry 的 SHA-512 integrity。
5. 检查两种 package 的私有可见性；上传 tracker `.tgz`、SHA-256、`release-manifest.json` 和固定镜像 digest 的 `compose.release.yml`。
6. 发布 Release 后更新 Docker channel。普通版本使用 `latest`，带 `-rc` 等预发布后缀的版本使用 `next` 并标记 prerelease。

Release 日志以 CHANGELOG 条目为正文，附加真实镜像 digest 和 tracker checksum。发布镜像包含 app 和 analytics 两种启动方式。Release 使用仓库的 GITHUB_TOKEN，不需要提交 PAT。

已完整发布的版本禁止再次执行发布，应递增版本号。失败的草稿可以重跑；若 SDK 已存在则只接受相同归档 integrity，不覆盖不同字节。若重跑归档不一致，保留已有版本并用新版本发布。不要删除或强推已发布 tag。镜像 digest、registry 包和 Release 是独立结果，失败时检查实际已发布的部分。

## 部署镜像

首次拉取私有 GHCR 镜像前，通过有 `read:packages` 权限的 GitHub 账户登录，token 从安全存储读入标准输入，不写进项目或 shell 历史。下载 Release 的 `compose.release.yml`，与该版本仓库的 `compose.yml` 组合：

```sh
docker compose -f compose.yml -f compose.release.yml --profile local-redis pull
docker compose -f compose.yml -f compose.release.yml --profile local-redis up -d --no-build
```

已有外部 Redis 时省略 `--profile local-redis` 并设置 REDIS_URL。override 固定已发布镜像 digest，避免 tag 变化。沿用现有 Compose project、卷、密钥和 APP_URL；备份 SQLite、DuckDB 与 Redis 后再升级，避免创建新空卷代替旧数据。

## 安装 tracker

项目 `.npmrc` 只设置 registry，凭据保存在本机安全配置中：

```ini
@evumi:registry=https://npm.pkg.github.com
```

用有包访问权限和 `read:packages` 的账号登录后安装具体版本：

```sh
npm login --scope=@evumi --auth-type=legacy --registry=https://npm.pkg.github.com
npm install @evumi/tracker@0.1.0
```

所有框架使用同一个包的子入口。也可下载私有 Release 中的 tarball，或使用自己部署的 `/sdk/evumi-tracker-<version>.tgz`，无需给浏览器 SDK 提供 registry 凭据。站点设置的 AI 接入 Skill 自动使用当前实例的 tarball 地址。

## 兼容旧开发实例

Mizu 开发实例必须保留原 Compose project、原卷、队列账本、Cookie 前缀及认证/加密密钥。旧 API key 保持原权限；品牌重命名不会清空数据或静默扩大权限。

参考：[GitHub 发布 Docker 镜像](https://docs.github.com/en/actions/tutorials/publish-packages/publish-docker-images)、[GHCR](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry)、[GitHub npm registry](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-npm-registry)。外部发布结果记录在 [进度记录](progress.md)。
