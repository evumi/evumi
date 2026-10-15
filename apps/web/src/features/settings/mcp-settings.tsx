import { useState, useRef } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@evumi/ui/components/button";
import { Card, CardContent } from "@evumi/ui/components/card";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
  DialogClose,
} from "@evumi/ui/components/dialog";
import { Skeleton } from "@evumi/ui/components/skeleton";
import { ErrorState } from "@evumi/ui";
import { Copy, Check, Unplug, ShieldCheck, Plug } from "lucide-react";
import { api } from "../../lib/api";
type Connection = {
  clientId: string;
  name: string | null;
  siteIds: string[];
  authorizedAt: number;
  revokedAt: number | null;
};
export function McpSettings({ siteId }: { siteId: string }) {
  const heading = useRef<HTMLHeadingElement>(null);
  const client = useQueryClient(),
    [copied, setCopied] = useState(false),
    [error, setError] = useState(""),
    [selected, setSelected] = useState<Connection | null>(null);
  const query = useQuery({
    queryKey: ["mcp-connections"],
    queryFn: () =>
      api<{ endpoint: string; connections: Connection[] }>(
        "/api/mcp/connections",
      ),
  });
  const revoke = useMutation({
    mutationFn: (id: string) =>
      api(
        "/api/mcp/connections/" + encodeURIComponent(id),
        undefined,
        "DELETE",
      ),
    onSuccess: async () => {
      setSelected(null);
      await client.invalidateQueries({ queryKey: ["mcp-connections"] });
    },
  });
  if (query.error)
    return (
      <ErrorState error={query.error} retry={() => void query.refetch()} />
    );
  if (!query.data) return <Skeleton className="h-72" />;
  const connections = query.data.connections.filter((c) =>
    c.siteIds.includes(siteId),
  );
  return (
    <div className="space-y-6">
      <Card className="gap-0 py-0">
        <CardContent className="space-y-6 p-5 sm:p-6">
          <header className="border-b border-border pb-5">
            <h2 className="flex items-center gap-2 text-base font-medium">
              <Plug className="size-4" />
              MCP 连接
            </h2>
            <p className="mt-1.5 text-sm leading-6 text-muted-foreground">
              在支持 MCP 的 AI 客户端中，通过浏览器登录 Evumi 并授权读取统计。
            </p>
          </header>
          <div className="space-y-2">
            <p className="text-sm font-medium">服务器地址 · Streamable HTTP</p>
            <div className="flex min-w-0 items-center gap-2 rounded-md bg-muted p-3">
              <code className="min-w-0 flex-1 break-all text-xs leading-5">
                {query.data.endpoint}
              </code>
              <Button
                variant="ghost"
                size="icon-32"
                aria-label="复制 MCP 地址"
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(query.data.endpoint);
                    setCopied(true);
                    setError("");
                  } catch {
                    setError("复制失败，请手动复制地址。");
                  }
                }}
              >
                {copied ? <Check /> : <Copy />}
              </Button>
            </div>
            {error && (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            )}
          </div>
          <ol className="space-y-3 text-sm leading-6">
            <li>
              <span className="mr-2 text-muted-foreground">1.</span>
              在客户端添加远程 MCP，粘贴以上服务器地址。
            </li>
            <li>
              <span className="mr-2 text-muted-foreground">2.</span>选择 OAuth
              或自动认证，在浏览器中登录。
            </li>
            <li>
              <span className="mr-2 text-muted-foreground">3.</span>
              确认应用名称与回调地址，选择允许读取的站点。
            </li>
          </ol>
          <div className="flex items-start gap-2 text-xs leading-5 text-muted-foreground">
            <ShieldCheck className="mt-0.5 size-4 shrink-0" />
            <p>
              授权仅允许读取概览、来源、页面、目标、漏斗与明细。无需复制 API
              密钥；无法修改设置或导出账户凭证。远程客户端需要可访问的 HTTPS
              部署地址。
            </p>
          </div>
        </CardContent>
      </Card>
      <Card className="gap-0 py-0">
        <CardContent className="p-5 sm:p-6">
          <h2 ref={heading} tabIndex={-1} className="text-base font-medium">
            我授权的应用
          </h2>
          <p className="mb-4 mt-1.5 text-sm leading-6 text-muted-foreground">
            展示你允许读取此站点的应用。撤销会终止该应用对所选全部站点的访问。
          </p>
          {connections.length ? (
            <ul className="divide-y divide-border">
              {connections.map((c) => (
                <li
                  key={c.clientId}
                  className="flex flex-wrap items-center justify-between gap-3 py-4"
                >
                  <div className="min-w-0">
                    <p className="break-all text-sm font-medium">
                      {c.name || "MCP 应用"}
                    </p>
                    <p className="mt-1 text-xs text-muted-foreground">
                      {c.revokedAt
                        ? "已撤销"
                        : `${c.siteIds.length} 个站点 · 只读`}{" "}
                      · {new Date(c.authorizedAt).toLocaleDateString()}
                    </p>
                  </div>
                  {!c.revokedAt && (
                    <Button
                      size="sm"
                      variant="outline"
                      iconLeft={<Unplug />}
                      onClick={() => {
                        revoke.reset();
                        setSelected(c);
                      }}
                    >
                      撤销授权
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          ) : (
            <p className="py-8 text-center text-sm text-muted-foreground">
              此站点还没有你授权的 MCP 应用
            </p>
          )}
        </CardContent>
      </Card>
      <Dialog
        open={!!selected}
        onOpenChange={(open) => {
          if (!open && !revoke.isPending) setSelected(null);
        }}
      >
        <DialogContent
          onCloseAutoFocus={(event) => {
            if (revoke.isSuccess) {
              event.preventDefault();
              heading.current?.focus();
            }
          }}
        >
          <DialogHeader>
            <DialogTitle>
              撤销 {selected?.name || "MCP 应用"} 的授权？
            </DialogTitle>
            <DialogDescription>
              已有访问令牌和刷新令牌会立即失效。之后需要重新登录授权。
            </DialogDescription>
          </DialogHeader>
          {revoke.error && (
            <p role="alert" className="text-sm text-destructive">
              {revoke.error.message}
            </p>
          )}
          <DialogFooter>
            <DialogClose asChild>
              <Button variant="outline" disabled={revoke.isPending}>
                取消
              </Button>
            </DialogClose>
            <Button
              variant="destructive"
              disabled={revoke.isPending}
              onClick={() => selected && revoke.mutate(selected.clientId)}
            >
              撤销授权
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
