# Evumi GitHub 发布

GitHub 组织与产品均为 **Evumi**；目标仓库 `evumi/evumi`，仓库及 SDK 包初始均为私有。此文记录发布流程，不代表已经创建仓库或完成发布。外部状态以 GitHub 的仓库、Actions、Release 和 Package 页面分别核实。

## 代码与 CI

代码在 `main`，Bun 锁定 1.3.14。`Validate Evumi` 对推送和 PR 执行冻结依赖安装、类型检查、普通单元检查、生产构建与 SDK 包验证。测试套件中的 Redis、HTTP、PG/ClickHouse 专项需要独立环境，不能把普通 CI 的跳过项记为通过。

上传仅包含源码、文档和锁文件；不包含 `.env`、本地数据库、Redis/DuckDB 数据卷、依赖目录、生成文件、截图或登录凭据。其他 workspace 均为 private，仅 `@evumi/tracker` 可发布。

## SDK

`@evumi/tracker` 的 `publishConfig` 指定 GitHub Packages 和 restricted。发布使用仓库工作流的 `GITHUB_TOKEN`，不往仓库保存 PAT，不发布到 npmjs.org。

```sh
bun install --frozen-lockfile
bun run check
bun run test
bun run sdk:pack
bun run sdk:verify
# 核对上述结果与包版本，推送对应标签触发发布。
git tag tracker-v0.1.0
git push origin tracker-v0.1.0
```

`Release tracker` 校验标签与包版本，创建私有仓库的 prerelease、上传 `.tgz` 与 SHA-256，然后发布 GitHub Packages 的 `next` 标签。Release 和 registry 是两个独立结果，必须分别检查；某一步失败不能声称已发布。现有 Release/包版本不会被工作流静默覆盖，重试前核对已经完成的步骤。

安装项目的 `.npmrc`：

```ini
@evumi:registry=https://npm.pkg.github.com
```

先用具有 `read:packages` 且能访问该包的账号登录，凭据存放在自己的本机配置；不要写进项目或提交到 Git。

```sh
npm login --scope=@evumi --auth-type=legacy --registry=https://npm.pkg.github.com
npm install @evumi/tracker@next
```

框架通过子入口导入，例如 `@evumi/tracker/react` 和 `@evumi/tracker/electron`。也可从私有 Release 下载 `.tgz` 后本地安装；私有 Release 需要 GitHub 访问权限，不是免认证的公开下载。当前自托管实例仍提供 `/sdk/evumi-tracker-0.1.0.tgz`。

## 旧开发版升级

新安装使用 Evumi 的 Compose 项目与卷名。已有 Mizu 开发实例必须沿用原 Compose project、原卷/挂载目录、Redis、认证、内部通信与令牌加密密钥和应用地址，不可直接创建一组空卷替换。SDK 接口与新 API key 使用 Evumi 名称；旧 API key 仍按原哈希、权限和撤销规则验证。旧 SDK 组件导出保留弃用别名。

以下标识作为兼容层保留：BullMQ 队列名和已提交账本字段、CE 导出包格式版本、身份 cookie 前缀、Sites 分页签名域、SDK 页面单例键。主题优先读取新键，旧键只作为回退。它们不属于产品显示名称，改名不清空数据和会话。

官方依据：[GitHub npm registry](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-npm-registry)。GitHub Packages 的公开包同样要求认证；今后公开仓库或 SDK 需明确变更可见性，不由此工作流自动开放。
