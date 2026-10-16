import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@evumi/ui/components/button";
import { Card, CardContent } from "@evumi/ui/components/card";
import { Skeleton } from "@evumi/ui/components/skeleton";
import { ErrorState } from "@evumi/ui";
import {
  Copy,
  Download,
  ChevronDown,
  ChevronUp,
  ArrowRight,
} from "lucide-react";
import { api } from "../../lib/api";

type IntegrationSkill = {
  filename: string;
  installPath: string;
  sdkVersion: string;
  mcpEndpoint: string;
  markdown: string;
};

export function AiIntegration({
  siteId,
  onSection,
}: {
  siteId: string;
  onSection: (section: string) => void;
}) {
  const [preview, setPreview] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [error, setError] = useState("");
  const query = useQuery({
    queryKey: ["site-settings", siteId, "integration-skill"],
    queryFn: () =>
      api<IntegrationSkill>(`/api/sites/${siteId}/settings/integration-skill`),
    staleTime: 0,
  });
  async function copy(text: string, message: string) {
    try {
      await navigator.clipboard.writeText(text);
      setFeedback(message);
      setError("");
    } catch {
      setFeedback("");
      setError("复制失败，请下载文件或展开内容后手动复制。");
    }
  }
  if (query.error)
    return (
      <ErrorState error={query.error} retry={() => void query.refetch()} />
    );
  if (!query.data) return <Skeleton className="h-80" />;
  const skill = query.data;
  return (
    <div className="space-y-6">
      <Card className="gap-0 py-0">
        <CardContent className="p-5 sm:p-6">
          <header className="border-b border-border pb-5">
            <h2 className="text-base font-medium">让 AI 帮你接入 Evumi</h2>
            <p className="mt-1.5 text-sm leading-6 text-muted-foreground">
              把接入 Skill 放进项目，AI 就能按本站配置安装
              SDK、接好路由和事件，并通过 MCP 查询统计。
            </p>
          </header>
          <div className="space-y-5 pt-5">
            <div className="flex flex-wrap items-center gap-2">
              <Button
                iconLeft={<Copy />}
                onClick={() => void copy(skill.markdown, "已复制完整 SKILL.md")}
              >
                复制 Skill
              </Button>
              <Button asChild variant="outline" iconLeft={<Download />}>
                <a
                  href={`/api/sites/${siteId}/settings/integration-skill/download`}
                  download="SKILL.md"
                >
                  下载 SKILL.md
                </a>
              </Button>
            </div>
            <p className="text-xs leading-5 text-muted-foreground">
              包含当前域名、SDK {skill.sdkVersion}、采集设置、地理统计口径和 MCP
              查询示例，不包含密钥。修改站点配置后请重新下载。
            </p>
            <ol className="space-y-5 text-sm leading-6">
              <li>
                <h3 className="font-medium">1. 放进项目</h3>
                <p className="mt-1 text-muted-foreground">
                  Codex 等支持 Agent Skills 的工具可从以下路径加载：
                </p>
                <div className="mt-2 flex min-w-0 items-center gap-2 rounded-md bg-muted p-3">
                  <code className="min-w-0 flex-1 break-all text-xs leading-5">
                    {skill.installPath}
                  </code>
                  <Button
                    size="icon-32"
                    variant="ghost"
                    aria-label="复制 Skill 安装路径"
                    onClick={() =>
                      void copy(skill.installPath, "已复制安装路径")
                    }
                  >
                    <Copy />
                  </Button>
                </div>
                <p className="mt-2 text-xs leading-5 text-muted-foreground">
                  Claude Code 可放到
                  .claude/skills/evumi-integration/SKILL.md。也可将文件直接交给
                  AI 阅读。
                </p>
              </li>
              <li>
                <h3 className="font-medium">2. 让 AI 接入项目</h3>
                <p className="mt-1 text-muted-foreground">
                  「使用 evumi-integration skill，按项目现有框架接入
                  Evumi，配置动态路由归并，并验证页面浏览和转化事件。」
                </p>
                <p className="mt-2 text-xs leading-5 text-muted-foreground">
                  支持 Next.js、TanStack、React、Vue、JavaScript 和
                  Electron；已有 Plausible 脚本也能迁移。
                </p>
              </li>
              <li>
                <h3 className="font-medium">3. 连接 MCP 查询数据</h3>
                <p className="mt-1 text-muted-foreground">
                  在 AI
                  客户端添加下方地址，通过浏览器登录并授权本站。之后可以问「本站最近
                  7 天访问量如何，哪些来源和页面带来了转化？」或「今天访客来自哪些国家和城市，未知位置占多少？」
                </p>
                <div className="mt-2 flex min-w-0 items-center gap-2 rounded-md bg-muted p-3">
                  <code className="min-w-0 flex-1 break-all text-xs leading-5">
                    {skill.mcpEndpoint}
                  </code>
                  <Button
                    size="icon-32"
                    variant="ghost"
                    aria-label="复制 AI 接入 MCP 地址"
                    onClick={() =>
                      void copy(skill.mcpEndpoint, "已复制 MCP 地址")
                    }
                  >
                    <Copy />
                  </Button>
                </div>
                <Button
                  variant="link"
                  className="mt-2 px-0"
                  iconRight={<ArrowRight />}
                  onClick={() => onSection("mcp")}
                >
                  连接与管理 MCP 授权
                </Button>
                <p className="text-xs leading-5 text-muted-foreground">
                  需要支持 OAuth 的远程 MCP 客户端。只读授权；下载 Skill
                  不会自动授权。远程客户端需要可访问的 HTTPS 地址。
                </p>
              </li>
            </ol>
            {feedback && (
              <p role="status" className="text-sm text-success">
                {feedback}
              </p>
            )}
            {error && (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            )}
            <div className="border-t border-border pt-4">
              <Button
                variant="ghost"
                className="justify-start px-0"
                iconRight={preview ? <ChevronUp /> : <ChevronDown />}
                aria-expanded={preview}
                aria-controls="integration-skill-preview"
                onClick={() => setPreview(!preview)}
              >
                {preview ? "收起 Skill 内容" : "预览 Skill 内容"}
              </Button>
              {preview && (
                <pre
                  id="integration-skill-preview"
                  tabIndex={0}
                  aria-label="SKILL.md 内容"
                  className="mt-3 max-h-[480px] overflow-auto rounded-md bg-muted p-4 text-xs leading-6"
                >
                  <code>{skill.markdown}</code>
                </pre>
              )}
            </div>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
