import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import * as m from "@evumi/i18n/messages";
import {
  RETENTION_DAYS_OPTIONS,
  type RetentionDays,
  type Site,
  type SiteDeleteResult,
  type SitePurgeResult,
  type SiteRetentionPolicy,
} from "@evumi/shared";
import { formatNumber } from "@evumi/ui";
import { Button } from "@evumi/ui/components/button";
import { Card, CardContent } from "@evumi/ui/components/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@evumi/ui/components/dialog";
import { Input } from "@evumi/ui/components/input";
import { Label } from "@evumi/ui/components/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@evumi/ui/components/select";
import { Skeleton } from "@evumi/ui/components/skeleton";
import { toast } from "@evumi/ui/components/sonner";
import { Archive, Check, Download, Trash2 } from "lucide-react";
import { api, apiErrorMessage, readJson } from "../../lib/api";
import {
  calendarDate,
  dayStart,
  shiftDate,
  validDate,
} from "../../lib/report-range";
import type { Me } from "../../lib/session";

function retentionLabel(days: RetentionDays): string {
  if (days === null) return m.lifecycle_retention_forever();
  if (days === 365) return m.lifecycle_retention_1_year();
  if (days === 730) return m.lifecycle_retention_2_years();
  return m.lifecycle_retention_days({ days });
}

function parseFilenameFromHeader(
  disposition: string | null,
  fallback: string,
): string {
  if (!disposition) return fallback;
  const match = /filename="([^"]+)"/i.exec(disposition);
  return match?.[1] || fallback;
}

async function downloadAuthenticatedFile(
  url: string,
  fallbackFilename: string,
): Promise<{ rows: number | null; truncated: boolean }> {
  const response = await fetch(url, { credentials: "same-origin" });
  if (!response.ok) {
    const data = await readJson(response);
    throw new Error(apiErrorMessage(response.status, data));
  }
  const blob = await response.blob();
  const filename = parseFilenameFromHeader(
    response.headers.get("content-disposition"),
    fallbackFilename,
  );
  const rowsHeader = response.headers.get("x-export-rows");
  const rows = rowsHeader !== null && /^\d+$/.test(rowsHeader) ? Number(rowsHeader) : null;
  const truncated = response.headers.get("x-export-truncated") === "true";

  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = objectUrl;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
  return { rows, truncated };
}

export function SiteRetentionSection({
  site,
  canManage,
}: {
  site: Site;
  canManage: boolean;
}) {
  const client = useQueryClient();
  const runTriggerRef = useRef<HTMLButtonElement | null>(null);
  const [selected, setSelected] = useState<string>("forever");
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [lastPurge, setLastPurge] = useState<SitePurgeResult | null>(null);

  const policyQuery = useQuery({
    queryKey: ["site-retention", site.id],
    queryFn: () =>
      api<SiteRetentionPolicy>(`/api/sites/${site.id}/retention`),
  });

  useEffect(() => {
    if (policyQuery.data) {
      setSelected(
        policyQuery.data.retentionDays === null
          ? "forever"
          : String(policyQuery.data.retentionDays),
      );
    }
  }, [policyQuery.data]);

  const savedDays = policyQuery.data?.retentionDays ?? null;
  const selectedDays: RetentionDays =
    selected === "forever" ? null : Number(selected);
  const dirty = policyQuery.data !== undefined && selectedDays !== savedDays;

  const optionValues: RetentionDays[] =
    savedDays !== null &&
    !(RETENTION_DAYS_OPTIONS as readonly (number | null)[]).includes(savedDays)
      ? [...RETENTION_DAYS_OPTIONS, savedDays]
      : [...RETENTION_DAYS_OPTIONS];

  const save = useMutation({
    mutationFn: () =>
      api<SiteRetentionPolicy>(
        `/api/sites/${site.id}/retention`,
        { retentionDays: selectedDays },
        "PUT",
      ),
    onSuccess: async (updated) => {
      client.setQueryData(["site-retention", site.id], updated);
      await client.invalidateQueries({ queryKey: ["site-settings", site.id] });
      toast.success(m.lifecycle_retention_saved());
    },
    onError: (error) => {
      toast.error(error.message);
    },
  });

  const runNow = useMutation({
    mutationFn: () =>
      api<SitePurgeResult>(`/api/sites/${site.id}/retention/run`, {}, "POST"),
    onSuccess: (result) => {
      setConfirmOpen(false);
      setLastPurge(result);
      const total =
        result.deletedEvents + result.deletedSessions + result.deletedBots;
      toast.success(
        total > 0
          ? m.lifecycle_retention_run_success({
              events: formatNumber(result.deletedEvents),
              sessions: formatNumber(result.deletedSessions),
              bots: formatNumber(result.deletedBots),
            })
          : m.lifecycle_retention_run_nothing(),
      );
    },
    onError: (error) => {
      toast.error(error.message);
    },
  });

  return (
    <Card className="gap-0 py-0">
      <CardContent className="p-5 sm:p-6">
        <div className="mb-6 border-b border-border pb-5">
          <h2 className="text-base font-medium">
            {m.lifecycle_retention_title()}
          </h2>
          <p className="mt-1.5 text-sm leading-6 text-muted-foreground">
            {m.lifecycle_retention_description()}
          </p>
        </div>

        {policyQuery.isPending ? (
          <Skeleton className="h-24 max-w-lg" />
        ) : (
          <div className="space-y-5">
            {policyQuery.error && (
              <p role="alert" className="text-sm text-destructive">
                {policyQuery.error.message}
              </p>
            )}

            <div className="max-w-lg space-y-2">
              <Label htmlFor="site-retention-select">
                {m.lifecycle_retention_period_label()}
              </Label>
              <Select
                value={selected}
                disabled={!canManage || save.isPending}
                onValueChange={(value) => {
                  setSelected(value);
                  save.reset();
                }}
              >
                <SelectTrigger
                  id="site-retention-select"
                  className="h-11 sm:h-10"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {optionValues.map((opt) => {
                    const val = opt === null ? "forever" : String(opt);
                    return (
                      <SelectItem key={val} value={val}>
                        {retentionLabel(opt)}
                      </SelectItem>
                    );
                  })}
                </SelectContent>
              </Select>
              {!canManage && (
                <p className="text-xs leading-5 text-muted-foreground">
                  {m.lifecycle_retention_admin_only()}
                </p>
              )}
            </div>

            {save.error && (
              <p role="alert" className="text-sm text-destructive">
                {save.error.message}
              </p>
            )}

            {lastPurge && (
              <p
                role="status"
                className="flex items-center gap-1.5 text-sm text-success"
              >
                <Check className="size-4 shrink-0" />
                <span>
                  {lastPurge.deletedEvents +
                    lastPurge.deletedSessions +
                    lastPurge.deletedBots >
                  0
                    ? m.lifecycle_retention_run_success({
                        events: formatNumber(lastPurge.deletedEvents),
                        sessions: formatNumber(lastPurge.deletedSessions),
                        bots: formatNumber(lastPurge.deletedBots),
                      })
                    : m.lifecycle_retention_run_nothing()}
                </span>
              </p>
            )}

            <div className="flex flex-wrap items-center gap-3">
              <Button
                type="button"
                className="min-h-11 sm:min-h-9"
                disabled={!canManage || !dirty || save.isPending}
                onClick={() => save.mutate()}
              >
                {save.isPending
                  ? m.lifecycle_saving()
                  : m.lifecycle_retention_save()}
              </Button>

              {savedDays !== null && (
                <Button
                  ref={runTriggerRef}
                  type="button"
                  variant="outline"
                  className="min-h-11 sm:min-h-9"
                  disabled={!canManage || dirty || runNow.isPending}
                  onClick={() => {
                    runNow.reset();
                    setConfirmOpen(true);
                  }}
                >
                  {m.lifecycle_retention_run_now()}
                </Button>
              )}
            </div>

            {savedDays !== null && dirty && (
              <p className="text-xs leading-5 text-muted-foreground">
                {m.lifecycle_retention_save_first_hint()}
              </p>
            )}
          </div>
        )}

        <Dialog open={confirmOpen} onOpenChange={setConfirmOpen}>
          <DialogContent
            className="max-w-[420px]"
            onCloseAutoFocus={(e) => {
              e.preventDefault();
              runTriggerRef.current?.focus();
            }}
          >
            <DialogHeader>
              <DialogTitle>
                {m.lifecycle_retention_run_confirm_title()}
              </DialogTitle>
              <DialogDescription>
                {m.lifecycle_retention_run_confirm_description({
                  domain: site.domain,
                  days: savedDays ?? 0,
                })}
              </DialogDescription>
            </DialogHeader>
            {runNow.error && (
              <p role="alert" className="text-sm text-destructive">
                {runNow.error.message}
              </p>
            )}
            <div className="flex justify-end gap-2">
              <Button
                type="button"
                variant="outline"
                className="min-h-11 sm:min-h-9"
                disabled={runNow.isPending}
                onClick={() => setConfirmOpen(false)}
              >
                {m.lifecycle_cancel()}
              </Button>
              <Button
                type="button"
                variant="destructive"
                className="min-h-11 sm:min-h-9"
                disabled={runNow.isPending}
                onClick={() => runNow.mutate()}
              >
                {m.lifecycle_retention_run_confirm_action()}
              </Button>
            </div>
          </DialogContent>
        </Dialog>
      </CardContent>
    </Card>
  );
}

type ExportRangePreset = "30d" | "90d" | "12m" | "all" | "custom";

export function SiteExportSection({ site }: { site: Site }) {
  const [preset, setPreset] = useState<ExportRangePreset>("30d");
  const [fromDate, setFromDate] = useState(() =>
    shiftDate(calendarDate(Date.now(), site.timezone), -30),
  );
  const [toDate, setToDate] = useState(() =>
    calendarDate(Date.now(), site.timezone),
  );
  const [rawFormat, setRawFormat] = useState<"csv" | "ndjson">("csv");
  const [rangeError, setRangeError] = useState<string | null>(null);
  const [zipPending, setZipPending] = useState(false);
  const [eventsPending, setEventsPending] = useState(false);

  function resolveRange(): { start: number; end: number } | null {
    const now = Date.now();
    if (preset === "30d") return { start: now - 30 * 86_400_000, end: now };
    if (preset === "90d") return { start: now - 90 * 86_400_000, end: now };
    if (preset === "12m") return { start: now - 365 * 86_400_000, end: now };
    if (preset === "all") {
      const start = Math.max(0, Math.min(site.createdAt || 0, now - 3650 * 86_400_000));
      return { start: start > 0 ? start : now - 3650 * 86_400_000, end: now };
    }
    if (!validDate(fromDate) || !validDate(toDate) || fromDate > toDate) {
      setRangeError(m.lifecycle_export_invalid_range());
      return null;
    }
    const start = dayStart(fromDate, site.timezone);
    const end = dayStart(shiftDate(toDate, 1), site.timezone);
    if (end <= start) {
      setRangeError(m.lifecycle_export_invalid_range());
      return null;
    }
    setRangeError(null);
    return { start, end };
  }

  async function handleZipDownload() {
    const range = resolveRange();
    if (!range) return;
    setZipPending(true);
    try {
      const params = new URLSearchParams({
        start: String(range.start),
        end: String(range.end),
      });
      await downloadAuthenticatedFile(
        `/api/sites/${site.id}/export/zip?${params.toString()}`,
        `${site.domain}-plausible-export.zip`,
      );
      toast.success(m.lifecycle_export_zip_success());
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : m.lifecycle_export_zip_action(),
      );
    } finally {
      setZipPending(false);
    }
  }

  async function handleEventsDownload() {
    const range = resolveRange();
    if (!range) return;
    setEventsPending(true);
    try {
      const params = new URLSearchParams({
        format: rawFormat,
        start: String(range.start),
        end: String(range.end),
      });
      const meta = await downloadAuthenticatedFile(
        `/api/sites/${site.id}/export/events?${params.toString()}`,
        `${site.domain}-events.${rawFormat}`,
      );
      const count = formatNumber(meta.rows ?? 0);
      toast.success(
        meta.truncated
          ? m.lifecycle_export_events_truncated({ rows: count })
          : m.lifecycle_export_events_success({ rows: count }),
      );
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : m.lifecycle_export_events_action(),
      );
    } finally {
      setEventsPending(false);
    }
  }

  return (
    <Card className="gap-0 py-0">
      <CardContent className="p-5 sm:p-6">
        <div className="mb-6 border-b border-border pb-5">
          <h2 className="text-base font-medium">
            {m.lifecycle_export_title()}
          </h2>
          <p className="mt-1.5 text-sm leading-6 text-muted-foreground">
            {m.lifecycle_export_description()}
          </p>
        </div>

        <div className="space-y-6">
          <div className="max-w-lg space-y-3">
            <div className="space-y-2">
              <Label htmlFor="export-range-select">
                {m.lifecycle_export_range_label()}
              </Label>
              <Select
                value={preset}
                onValueChange={(v) => {
                  setPreset(v as ExportRangePreset);
                  setRangeError(null);
                }}
              >
                <SelectTrigger
                  id="export-range-select"
                  className="h-11 sm:h-10"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="30d">
                    {m.lifecycle_export_range_30d()}
                  </SelectItem>
                  <SelectItem value="90d">
                    {m.lifecycle_export_range_90d()}
                  </SelectItem>
                  <SelectItem value="12m">
                    {m.lifecycle_export_range_12m()}
                  </SelectItem>
                  <SelectItem value="all">
                    {m.lifecycle_export_range_all()}
                  </SelectItem>
                  <SelectItem value="custom">
                    {m.lifecycle_export_range_custom()}
                  </SelectItem>
                </SelectContent>
              </Select>
            </div>

            {preset === "custom" && (
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor="export-from-date">
                    {m.lifecycle_export_from_label()}
                  </Label>
                  <Input
                    id="export-from-date"
                    type="date"
                    className="h-11 sm:h-10"
                    value={fromDate}
                    onChange={(e) => {
                      setFromDate(e.target.value);
                      setRangeError(null);
                    }}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="export-to-date">
                    {m.lifecycle_export_to_label()}
                  </Label>
                  <Input
                    id="export-to-date"
                    type="date"
                    className="h-11 sm:h-10"
                    value={toDate}
                    onChange={(e) => {
                      setToDate(e.target.value);
                      setRangeError(null);
                    }}
                  />
                </div>
              </div>
            )}

            {rangeError && (
              <p role="alert" className="text-sm text-destructive">
                {rangeError}
              </p>
            )}
          </div>

          <div className="divide-y divide-border">
            <div className="space-y-3 pb-5">
              <div>
                <h3 className="text-sm font-medium">
                  {m.lifecycle_export_zip_title()}
                </h3>
                <p className="mt-1 text-xs leading-5 text-muted-foreground">
                  {m.lifecycle_export_zip_description()}
                </p>
              </div>
              <Button
                type="button"
                variant="outline"
                className="min-h-11 sm:min-h-9"
                disabled={zipPending}
                onClick={() => void handleZipDownload()}
              >
                <Archive className="size-4" />
                {zipPending
                  ? m.lifecycle_export_downloading()
                  : m.lifecycle_export_zip_action()}
              </Button>
            </div>

            <div className="space-y-3 pt-5">
              <div>
                <h3 className="text-sm font-medium">
                  {m.lifecycle_export_events_title()}
                </h3>
                <p className="mt-1 text-xs leading-5 text-muted-foreground">
                  {m.lifecycle_export_events_description()}
                </p>
              </div>
              <div className="flex flex-wrap items-end gap-3">
                <div className="w-40 space-y-1.5">
                  <Label htmlFor="export-events-format">
                    {m.lifecycle_export_events_format_label()}
                  </Label>
                  <Select
                    value={rawFormat}
                    onValueChange={(v) => setRawFormat(v as "csv" | "ndjson")}
                  >
                    <SelectTrigger
                      id="export-events-format"
                      className="h-11 sm:h-10"
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="csv">
                        {m.lifecycle_export_events_csv()}
                      </SelectItem>
                      <SelectItem value="ndjson">
                        {m.lifecycle_export_events_ndjson()}
                      </SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <Button
                  type="button"
                  variant="outline"
                  className="min-h-11 sm:min-h-10"
                  disabled={eventsPending}
                  onClick={() => void handleEventsDownload()}
                >
                  <Download className="size-4" />
                  {eventsPending
                    ? m.lifecycle_export_downloading()
                    : m.lifecycle_export_events_action()}
                </Button>
              </div>
            </div>
          </div>
        </div>
      </CardContent>
    </Card>
  );
}

export function SiteDeleteSection({
  site,
  canManage,
  teamSlug,
  onDeleted,
}: {
  site: Site;
  canManage: boolean;
  teamSlug?: string;
  onDeleted?: () => void;
}) {
  const client = useQueryClient();
  const navigate = useNavigate();
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const [open, setOpen] = useState(false);
  const [typedDomain, setTypedDomain] = useState("");

  const domainMatches =
    typedDomain.trim().toLowerCase() === site.domain.toLowerCase();

  function resolveTeamSlug(): string | undefined {
    if (teamSlug) return teamSlug;
    const workspaces = client.getQueriesData<Omit<Me, "user">>({
      queryKey: ["workspace"],
    });
    for (const [, data] of workspaces) {
      const team = data?.teams?.find((item) => item.id === site.teamId);
      if (team?.slug) return team.slug;
    }
    return undefined;
  }

  const remove = useMutation({
    mutationFn: () =>
      api<SiteDeleteResult>(
        `/api/sites/${site.id}`,
        { confirmDomain: typedDomain.trim() },
        "DELETE",
      ),
    onSuccess: async () => {
      const slug = resolveTeamSlug();
      setOpen(false);
      setTypedDomain("");
      toast.success(m.lifecycle_delete_success({ domain: site.domain }));
      client.removeQueries({ queryKey: ["site-access"] });
      client.removeQueries({ queryKey: ["site-settings", site.id] });
      await Promise.all([
        client.invalidateQueries({ queryKey: ["workspace"] }),
        client.invalidateQueries({ queryKey: ["public-sites"] }),
      ]);
      onDeleted?.();
      if (slug) {
        await navigate({
          to: "/$teamSlug/sites",
          params: { teamSlug: slug },
          search: {},
          replace: true,
        });
      } else {
        await navigate({ to: "/sites", search: {}, replace: true });
      }
    },
    onError: (error) => {
      toast.error(error.message);
    },
  });

  return (
    <Card className="gap-0 py-0">
      <CardContent className="p-5 sm:p-6">
        <div className="mb-6 border-b border-border pb-5">
          <h2 className="text-base font-medium text-destructive">
            {m.lifecycle_delete_title()}
          </h2>
          <p className="mt-1.5 text-sm leading-6 text-muted-foreground">
            {m.lifecycle_delete_description({ domain: site.domain })}
          </p>
        </div>

        <div className="space-y-3">
          {!canManage && (
            <p className="text-xs leading-5 text-muted-foreground">
              {m.lifecycle_delete_admin_only()}
            </p>
          )}
          <Button
            ref={triggerRef}
            type="button"
            variant="destructive"
            className="min-h-11 sm:min-h-9"
            disabled={!canManage}
            onClick={() => {
              setTypedDomain("");
              remove.reset();
              setOpen(true);
            }}
          >
            <Trash2 className="size-4" />
            {m.lifecycle_delete_action()}
          </Button>
        </div>

        <Dialog
          open={open}
          onOpenChange={(next) => {
            if (!remove.isPending) setOpen(next);
          }}
        >
          <DialogContent
            className="max-w-[420px]"
            onCloseAutoFocus={(e) => {
              e.preventDefault();
              triggerRef.current?.focus();
            }}
          >
            <DialogHeader>
              <DialogTitle className="text-destructive">
                {m.lifecycle_delete_dialog_title({ domain: site.domain })}
              </DialogTitle>
              <DialogDescription>
                {m.lifecycle_delete_dialog_description()}
              </DialogDescription>
            </DialogHeader>

            <form
              className="space-y-4"
              onSubmit={(event) => {
                event.preventDefault();
                if (domainMatches && !remove.isPending) remove.mutate();
              }}
            >
              <div className="space-y-2">
                <Label htmlFor="delete-site-confirm-domain">
                  {m.lifecycle_delete_input_label({ domain: site.domain })}
                </Label>
                <Input
                  id="delete-site-confirm-domain"
                  className="h-11 font-mono text-sm sm:h-10"
                  value={typedDomain}
                  placeholder={site.domain}
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  disabled={remove.isPending}
                  onChange={(e) => setTypedDomain(e.target.value)}
                />
              </div>

              {remove.error && (
                <p role="alert" className="text-sm text-destructive">
                  {remove.error.message}
                </p>
              )}

              <div className="flex justify-end gap-2">
                <Button
                  type="button"
                  variant="outline"
                  className="min-h-11 sm:min-h-9"
                  disabled={remove.isPending}
                  onClick={() => setOpen(false)}
                >
                  {m.lifecycle_cancel()}
                </Button>
                <Button
                  type="submit"
                  variant="destructive"
                  className="min-h-11 sm:min-h-9"
                  disabled={!domainMatches || remove.isPending}
                >
                  {remove.isPending
                    ? m.lifecycle_delete_deleting()
                    : m.lifecycle_delete_confirm_action()}
                </Button>
              </div>
            </form>
          </DialogContent>
        </Dialog>
      </CardContent>
    </Card>
  );
}
