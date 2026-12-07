import { getLocale } from "@evumi/i18n";
import * as m from "@evumi/i18n/messages";
import { useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  shareLinkLockedPeriods,
  type SavedSegment,
  type ShareLink,
  type Site,
} from "@evumi/shared";
import { Card, CardContent } from "@evumi/ui/components/card";
import { Button } from "@evumi/ui/components/button";
import { Input } from "@evumi/ui/components/input";
import { Label } from "@evumi/ui/components/label";
import { Checkbox } from "@evumi/ui/components/checkbox";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@evumi/ui/components/select";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@evumi/ui/components/dialog";
import { Skeleton } from "@evumi/ui/components/skeleton";
import { toast } from "@evumi/ui/components/sonner";
import { EmptyState, ErrorState } from "@evumi/ui";
import {
  CalendarDays,
  Code2,
  Copy,
  Eye,
  EyeOff,
  ExternalLink,
  Filter,
  Lock,
  Plus,
  Trash2,
} from "lucide-react";
import { api } from "../../lib/api";
import { periods } from "../../lib/report-range";

const NONE_VALUE = "__none__";

function periodLabel(periodId: string): string {
  return periods.find((p) => p.id === periodId)?.label ?? periodId;
}

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function buildEmbedSnippet(url: string, title: string): string {
  const embedUrl = `${url}?embed=true&theme=system`;
  return `<iframe src="${escapeHtmlAttr(embedUrl)}" loading="lazy" style="width:100%;height:720px;border:0;" title="${escapeHtmlAttr(title)}"></iframe>`;
}

export function ShareLinksPanel({
  site,
  canManage,
}: {
  site: Site;
  canManage: boolean;
}) {
  const client = useQueryClient();
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const revokeTriggerRef = useRef<HTMLButtonElement | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [revoking, setRevoking] = useState<ShareLink | null>(null);
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [segmentId, setSegmentId] = useState(NONE_VALUE);
  const [lockedPeriod, setLockedPeriod] = useState(NONE_VALUE);
  const [expiryPreset, setExpiryPreset] = useState("never");
  const [allowEmbed, setAllowEmbed] = useState(false);

  const linksQuery = useQuery({
    queryKey: ["site-share-links", site.id],
    queryFn: () => api<ShareLink[]>(`/api/sites/${site.id}/share-links`),
    enabled: canManage,
    retry: false,
  });

  const segmentsQuery = useQuery({
    queryKey: ["site-segments", site.id],
    queryFn: () => api<SavedSegment[]>(`/api/sites/${site.id}/segments`),
    enabled: canManage,
    retry: false,
  });

  const siteSegments = (segmentsQuery.data ?? []).filter((s) => s.type === "site");
  const segmentNames = new Map(siteSegments.map((s) => [s.id, s.name]));

  const resetForm = () => {
    setName("");
    setPassword("");
    setShowPassword(false);
    setSegmentId(NONE_VALUE);
    setLockedPeriod(NONE_VALUE);
    setExpiryPreset("never");
    setAllowEmbed(false);
  };

  const createMutation = useMutation({
    mutationFn: () => {
      const now = Date.now();
      const expiresAt =
        expiryPreset === "7d"
          ? now + 7 * 86_400_000
          : expiryPreset === "30d"
            ? now + 30 * 86_400_000
            : expiryPreset === "90d"
              ? now + 90 * 86_400_000
              : null;
      return api<ShareLink>(
        `/api/sites/${site.id}/share-links`,
        {
          name: name.trim(),
          password: password || null,
          segmentId: segmentId === NONE_VALUE ? null : segmentId,
          lockedPeriod: lockedPeriod === NONE_VALUE ? null : lockedPeriod,
          allowEmbed,
          expiresAt,
        },
        "POST",
      );
    },
    onSuccess: async () => {
      toast.success(m.share_links_created());
      resetForm();
      setCreateOpen(false);
      await client.invalidateQueries({ queryKey: ["site-share-links", site.id] });
    },
  });

  const revokeMutation = useMutation({
    mutationFn: (linkId: string) =>
      api<{ revoked: true }>(
        `/api/sites/${site.id}/share-links/${encodeURIComponent(linkId)}`,
        undefined,
        "DELETE",
      ),
    onSuccess: async () => {
      toast.success(m.share_links_revoked());
      setRevoking(null);
      await client.invalidateQueries({ queryKey: ["site-share-links", site.id] });
    },
  });

  const origin = typeof window === "undefined" ? "" : window.location.origin;

  const copyText = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast.success(m.copied_8f6f8d());
    } catch {
      toast.error(m.operation_failed_please_try_again_e113c7());
    }
  };

  return (
    <Card className="gap-0 py-0">
      <CardContent className="space-y-5 p-5 sm:p-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <h2
              ref={headingRef}
              tabIndex={-1}
              className="text-base font-semibold focus:outline-none"
            >
              {m.share_links_title()}
            </h2>
            <p className="mt-1.5 max-w-2xl text-sm leading-6 text-muted-foreground">
              {m.share_links_description()}
            </p>
          </div>
          {canManage && (
            <Button
              className="min-h-11 sm:min-h-9"
              onClick={() => {
                createMutation.reset();
                setCreateOpen(true);
              }}
            >
              <Plus className="size-4" />
              {m.share_links_create()}
            </Button>
          )}
        </div>

        {!canManage ? (
          <p className="text-sm text-muted-foreground">
            {m.only_team_owners_or_administrators_fcbd13()}
          </p>
        ) : linksQuery.isPending ? (
          <div className="space-y-3">
            <Skeleton className="h-16 w-full" />
            <Skeleton className="h-16 w-full" />
          </div>
        ) : linksQuery.error ? (
          <ErrorState
            error={linksQuery.error}
            retry={() => void linksQuery.refetch()}
          />
        ) : !linksQuery.data.length ? (
          <EmptyState title={m.share_links_empty_title()}>
            {m.share_links_empty_help()}
          </EmptyState>
        ) : (
          <div className="divide-y divide-border border-t border-border">
            {linksQuery.data.map((link) => {
              const path = `/share/${encodeURIComponent(link.slug)}`;
              const fullUrl = `${origin}${path}`;
              const segName = link.segmentId
                ? segmentNames.get(link.segmentId)
                : null;
              return (
                <div
                  key={link.id}
                  className="flex flex-col gap-3 py-4 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="min-w-0 flex-1 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate text-sm font-medium text-foreground">
                        {link.name}
                      </span>
                      {link.hasPassword && (
                        <span className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
                          <Lock className="size-3" />
                          {m.share_links_badge_password()}
                        </span>
                      )}
                      {link.allowEmbed && (
                        <span className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
                          <Code2 className="size-3" />
                          {m.share_links_badge_embed()}
                        </span>
                      )}
                      {link.segmentId && (
                        <span className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
                          <Filter className="size-3" />
                          {segName || m.share_links_badge_segment()}
                        </span>
                      )}
                      {link.lockedPeriod && (
                        <span className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
                          <CalendarDays className="size-3" />
                          {periodLabel(link.lockedPeriod)}
                        </span>
                      )}
                      {link.expiresAt && (
                        <span className="text-xs text-muted-foreground">
                          {m.share_links_expires_on()}{" "}
                          {new Date(link.expiresAt).toLocaleDateString(getLocale())}
                        </span>
                      )}
                    </div>
                    <p
                      className="truncate font-mono text-xs text-muted-foreground"
                      title={fullUrl}
                    >
                      {fullUrl}
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      variant="outline"
                      size="sm"
                      className="min-h-11 sm:min-h-8"
                      onClick={() => void copyText(fullUrl)}
                    >
                      <Copy className="size-3.5" />
                      {m.share_links_copy_link()}
                    </Button>
                    {link.allowEmbed && (
                      <Button
                        variant="outline"
                        size="sm"
                        className="min-h-11 sm:min-h-8"
                        onClick={() =>
                          void copyText(
                            buildEmbedSnippet(
                              fullUrl,
                              `${site.name || site.domain} – ${link.name}`,
                            ),
                          )
                        }
                      >
                        <Code2 className="size-3.5" />
                        {m.share_links_copy_embed()}
                      </Button>
                    )}
                    <Button
                      asChild
                      variant="outline"
                      size="icon"
                      className="size-11 sm:size-8"
                      aria-label={m.open_public_analytics_63cb24()}
                    >
                      <a href={path} target="_blank" rel="noopener noreferrer">
                        <ExternalLink className="size-4" />
                      </a>
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="size-11 text-destructive hover:text-destructive sm:size-8"
                      aria-label={`${m.share_links_revoke()} ${link.name}`}
                      onClick={(event) => {
                        revokeTriggerRef.current = event.currentTarget;
                        revokeMutation.reset();
                        setRevoking(link);
                      }}
                    >
                      <Trash2 className="size-4" />
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </CardContent>

      <Dialog
        open={createOpen}
        onOpenChange={(open) => {
          setCreateOpen(open);
          if (!open) createMutation.reset();
        }}
      >
        <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{m.share_links_create_title()}</DialogTitle>
            <DialogDescription>
              {m.share_links_create_description()}
            </DialogDescription>
          </DialogHeader>
          <form
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              createMutation.mutate();
            }}
          >
            <div className="space-y-2">
              <Label htmlFor="share-link-name">
                {m.share_links_name_label()}
              </Label>
              <Input
                id="share-link-name"
                value={name}
                maxLength={80}
                required
                placeholder={m.share_links_name_placeholder()}
                onChange={(e) => setName(e.target.value)}
              />
            </div>

            <div className="space-y-2">
              <Label htmlFor="share-link-password">
                {m.share_links_password_label()}
              </Label>
              <div className="relative">
                <Input
                  id="share-link-password"
                  type={showPassword ? "text" : "password"}
                  value={password}
                  maxLength={128}
                  autoComplete="new-password"
                  className="pr-11"
                  placeholder={m.share_links_password_placeholder()}
                  onChange={(e) => setPassword(e.target.value)}
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="absolute top-1/2 right-1 size-9 -translate-y-1/2 text-muted-foreground"
                  aria-label={
                    showPassword
                      ? m.share_links_hide_password()
                      : m.share_links_show_password()
                  }
                  onClick={() => setShowPassword((v) => !v)}
                >
                  {showPassword ? (
                    <EyeOff className="size-4" />
                  ) : (
                    <Eye className="size-4" />
                  )}
                </Button>
              </div>
              <p className="text-xs text-muted-foreground">
                {m.share_links_password_help()}
              </p>
            </div>

            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-2">
                <Label htmlFor="share-link-segment">
                  {m.share_links_segment_label()}
                </Label>
                <Select value={segmentId} onValueChange={setSegmentId}>
                  <SelectTrigger id="share-link-segment">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={NONE_VALUE}>
                      {m.share_links_segment_none()}
                    </SelectItem>
                    {siteSegments.map((seg) => (
                      <SelectItem key={seg.id} value={seg.id}>
                        {seg.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-2">
                <Label htmlFor="share-link-period">
                  {m.share_links_period_label()}
                </Label>
                <Select value={lockedPeriod} onValueChange={setLockedPeriod}>
                  <SelectTrigger id="share-link-period">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={NONE_VALUE}>
                      {m.share_links_period_flexible()}
                    </SelectItem>
                    {shareLinkLockedPeriods.map((period) => (
                      <SelectItem key={period} value={period}>
                        {periodLabel(period)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>

            <div className="space-y-2">
              <Label htmlFor="share-link-expiry">
                {m.share_links_expiry_label()}
              </Label>
              <Select value={expiryPreset} onValueChange={setExpiryPreset}>
                <SelectTrigger id="share-link-expiry">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="never">
                    {m.share_links_expiry_never()}
                  </SelectItem>
                  <SelectItem value="7d">
                    {m.share_links_expiry_7d()}
                  </SelectItem>
                  <SelectItem value="30d">
                    {m.share_links_expiry_30d()}
                  </SelectItem>
                  <SelectItem value="90d">
                    {m.share_links_expiry_90d()}
                  </SelectItem>
                </SelectContent>
              </Select>
            </div>

            <Label className="flex min-h-11 items-start gap-3 py-1 leading-5">
              <Checkbox
                className="mt-0.5"
                checked={allowEmbed}
                onCheckedChange={(v) => setAllowEmbed(v === true)}
              />
              <span>
                {m.share_links_allow_embed()}
                <span className="mt-1 block text-xs font-normal text-muted-foreground">
                  {m.share_links_allow_embed_help()}
                </span>
              </span>
            </Label>

            {createMutation.error && (
              <p role="alert" className="text-sm text-destructive">
                {createMutation.error.message}
              </p>
            )}

            <DialogFooter className="gap-2">
              <Button
                type="button"
                variant="outline"
                className="min-h-11 sm:min-h-9"
                onClick={() => setCreateOpen(false)}
              >
                {m.cancel_2cd0f3()}
              </Button>
              <Button
                type="submit"
                className="min-h-11 sm:min-h-9"
                disabled={
                  createMutation.isPending ||
                  !name.trim() ||
                  (password.length > 0 && password.length < 6)
                }
              >
                {createMutation.isPending
                  ? m.saving_ff509c()
                  : m.share_links_create()}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog
        open={!!revoking}
        onOpenChange={(open) => {
          if (!open) setRevoking(null);
        }}
      >
        <DialogContent
          className="sm:max-w-[420px]"
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (revokeTriggerRef.current?.isConnected) {
              revokeTriggerRef.current.focus();
            } else {
              headingRef.current?.focus();
            }
          }}
        >
          <DialogHeader>
            <DialogTitle>{m.share_links_revoke_title()}</DialogTitle>
            <DialogDescription>
              {m.share_links_revoke_description()}
            </DialogDescription>
          </DialogHeader>
          {revokeMutation.error && (
            <p role="alert" className="text-sm text-destructive">
              {revokeMutation.error.message}
            </p>
          )}
          <DialogFooter className="gap-2">
            <Button
              type="button"
              variant="outline"
              className="min-h-11 sm:min-h-9"
              onClick={() => setRevoking(null)}
            >
              {m.cancel_2cd0f3()}
            </Button>
            <Button
              type="button"
              variant="destructive"
              className="min-h-11 sm:min-h-9"
              disabled={revokeMutation.isPending}
              onClick={() => revoking && revokeMutation.mutate(revoking.id)}
            >
              {m.share_links_revoke()}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  );
}
