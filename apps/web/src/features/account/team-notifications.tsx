import { useCallback, useState, useRef, useMemo, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import * as m from "@evumi/i18n/messages";
import { getLocale } from "@evumi/i18n";
import { DataTable, DataTablePagination } from "@evumi/data-table";
import { Button } from "@evumi/ui/components/button";
import { Input } from "@evumi/ui/components/input";
import { Tabs, TabsList, TabsTrigger } from "@evumi/ui/components/tabs";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@evumi/ui/components/dialog";
import { Skeleton } from "@evumi/ui/components/skeleton";
import { toast } from "@evumi/ui/components/sonner";
import { ErrorState } from "@evumi/ui";
import {
  MoreHorizontal,
  Pencil,
  Pause,
  Play,
  Archive,
  Eye,
  RotateCcw,
  Search,
  Send,
  Plus,
  ExternalLink,
} from "lucide-react";
import type { Site, NotificationProvider } from "@evumi/shared";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
} from "@evumi/ui/components/dropdown-menu";
import {
  ProviderIcon,
  providerName,
  ruleKindLabel,
  NotificationStatus,
} from "./notification-presentation";
import { api } from "../../lib/api";
import { useDebouncedUrlSearch } from "../../lib/use-debounced-value";
import {
  useNotificationQuery,
  useAgentQuery,
} from "../../lib/notification-query";
import { SettingsSection, Feedback, message } from "./settings-shared";
import {
  ChannelForm,
  RuleForm,
  NotificationSelect,
  notificationStatus,
} from "./notification-forms";

const formatTime = (value: number | null) =>
  value
    ? new Intl.DateTimeFormat(getLocale(), {
        dateStyle: "short",
        timeStyle: "short",
      }).format(value)
    : "—";
function notificationError(code: string, status: string) {
  if (code === "email_channels_disabled") return m.notification_error_email_disabled();
  if (code === "recipient_email_daily_limit") return m.notification_error_email_recipient_limit();
  if (code === "team_email_daily_limit") return m.notification_error_email_team_limit();
  if (["email_not_configured", "email_configuration_invalid"].includes(code)) return m.notification_error_email_config();
  if (code === "provider_quota_exceeded") return m.notification_error_email_provider_quota();
  if (status === "ambiguous") return m.notification_error_uncertain();
  if (["delivery_timeout", "dns_timeout"].includes(code))
    return m.notification_error_timeout();
  if (["network_error", "dns_unavailable", "transport_failed"].includes(code))
    return m.notification_error_network();
  if (["local_rate_limited", "provider_rate_limited"].includes(code))
    return m.notification_error_rate_limit();
  if (code === "invalid_credentials") return m.notification_error_credentials();
  if (code === "bark_device_key_unknown")
    return m.notification_error_bark_device_key();
  if (["destination_blocked", "redirect_rejected"].includes(code))
    return m.notification_error_destination();
  if (code === "provider_unavailable")
    return m.notification_error_unavailable();
  if (code === "provider_rejected") return m.notification_error_rejected();
  if (["report_expired", "attempts_exhausted"].includes(code))
    return m.notification_error_expired();
  if (
    [
      "authorization_revoked",
      "channel_inactive",
      "rule_changed",
      "configuration_unavailable",
    ].includes(code)
  )
    return m.notification_error_configuration();
  return m.notification_error_unknown();
}
export function TeamNotifications({
  teamId,
  sites,
}: {
  teamId: string;
  sites: Site[];
}) {
  const [state, setState] = useNotificationQuery(),
    commitSearch = useCallback(
      (search: string) => {
        void setState({ search, page: 1 }, { history: "replace" });
      },
      [setState],
    ),
    [searchDraft, setSearchDraft, resetSearchDraft] = useDebouncedUrlSearch(
      state.search,
      commitSearch,
      200,
      state.tab,
    ),
    client = useQueryClient(),
    [dialog, setDialog] = useState<{
      kind: "channel" | "rule" | "preview" | "delivery";
      instance: number;
      data?: any;
    } | null>(null),
    [confirmation, setConfirmation] = useState<{
      description: string;
      run: () => Promise<unknown>;
      success: string;
    } | null>(null),
    [busy, setBusy] = useState(false),
    [formPending, setFormPending] = useState(false),
    [error, setError] = useState("");
  const dialogInstance = useRef(0);
  const focusReturn = useRef<HTMLElement | null>(null);
  const lastDialog = useRef<typeof dialog>(null);
  if (dialog) lastDialog.current = dialog;
  const dialogContent = dialog ?? lastDialog.current;
  const base = `/api/teams/${teamId}/notifications`,
    offset = (state.page - 1) * 25;
  const notificationScope = `${teamId}:${state.tab}`;
  const query = useQuery<{ rows: any[]; total: number }>({
    queryKey: ["notifications", teamId, state],
    meta: { notificationScope },
    placeholderData: (previous, previousQuery) =>
      previousQuery?.meta?.notificationScope === notificationScope ? previous : undefined,
    queryFn: ({ signal }) =>
      api<{ rows: any[]; total: number }>(
        `${base}/${state.tab}?` +
          new URLSearchParams({
            search: state.search,
            status: state.status,
            sort: state.sort,
            direction: state.direction,
            limit: "25",
            offset: String(offset),
          }),
        undefined,
        "GET",
        signal,
      ),
    refetchInterval: state.tab === "deliveries" ? 5000 : false,
  });
  const deliveryId =
    dialogContent?.kind === "delivery" ? dialogContent.data.id : undefined;
  const deliveryQuery = useQuery({
    queryKey: ["notification-delivery", teamId, deliveryId],
    queryFn: () => api<any>(`${base}/deliveries/${deliveryId}`),
    enabled: dialog?.kind === "delivery" && !!deliveryId,
    refetchInterval: (query) =>
      dialog?.kind === "delivery" &&
      ["queued", "sending", "retrying"].includes(
        query.state.data?.status ?? dialog.data.status,
      )
        ? 2000
        : false,
  });
  const delivery = deliveryQuery.data ?? dialogContent?.data;
  const channels = useQuery({
    queryKey: ["notification-channel-options", teamId],
    enabled: dialog?.kind === "rule",
    queryFn: async () => {
      const rows: any[] = [];
      for (const status of ["", "archived"]) {
        let complete = false;
        for (let offset = 0; offset <= 100000; offset += 100) {
          const data = await api<{ rows: any[]; total: number }>(
            `${base}/channels?limit=100&offset=${offset}&status=${status}`,
          );
          rows.push(...data.rows);
          if (offset + data.rows.length >= data.total) {
            complete = true;
            break;
          }
          if (!data.rows.length)
            throw new Error(m.notification_options_incomplete());
        }
        if (!complete) throw new Error(m.notification_options_incomplete());
      }
      return rows;
    },
  });
  const refresh = async () => {
    await client.invalidateQueries({
      queryKey: ["notification-delivery", teamId],
    });
    await client.invalidateQueries({ queryKey: ["notifications", teamId] });
    await client.invalidateQueries({
      queryKey: ["notification-channel-options", teamId],
    });
  };
  const saved = () => {
    setDialog(null);
    void refresh();
  };
  async function action(
    run: () => Promise<any>,
    success?: string,
    onResult?: (value: any) => void,
  ) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const value = await run();
      onResult?.(value);
      if (success) toast.success(success);
      await refresh();
    } catch (e) {
      setError(message(e));
      toast.error(message(e));
    } finally {
      setBusy(false);
    }
  }
  const labels = notificationStatus(),
    tabLabels = {
      channels: m.notification_channels(),
      rules: m.notification_rules(),
      deliveries: m.notification_deliveries(),
    };
  const openDialog = (next: Omit<NonNullable<typeof dialog>, "instance">) =>
    setDialog({ ...next, instance: ++dialogInstance.current });
  const rowActions = (row: any): ReactNode => (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          className="size-11 sm:size-9"
          disabled={busy}
          onPointerDown={(event) => {
            focusReturn.current = event.currentTarget;
          }}
          onKeyDown={(event) => {
            focusReturn.current = event.currentTarget;
          }}
          onFocus={(event) => {
            focusReturn.current = event.currentTarget;
          }}
          aria-label={`${m.notification_more()}: ${row.name ?? formatTime(row.createdAt)}`}
        >
          <MoreHorizontal className="size-4" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        className="w-44"
        onCloseAutoFocus={(event) => {
          if (dialog || confirmation) event.preventDefault();
        }}
      >
        {state.tab !== "deliveries" && row.status !== "archived" && (
          <>
            <DropdownMenuItem
              onSelect={() =>
                openDialog({
                  kind: state.tab === "channels" ? "channel" : "rule",
                  data: row,
                })
              }
            >
              <Pencil />
              {m.notification_edit()}
            </DropdownMenuItem>
            {state.tab === "channels" ? (
              <DropdownMenuItem
                onSelect={() =>
                  void action(
                    () =>
                      api(`${base}/test`, {
                        channelId: row.id,
                        idempotencyKey: crypto.randomUUID(),
                      }),
                    m.notification_queued(),
                  )
                }
              >
                <Send />
                {m.notification_test()}
              </DropdownMenuItem>
            ) : (
              <DropdownMenuItem
                onSelect={() =>
                  void action(
                    () => api(`${base}/preview`, { ruleId: row.id }),
                    undefined,
                    (data) => openDialog({ kind: "preview", data }),
                  )
                }
              >
                <Eye />
                {m.notification_preview()}
              </DropdownMenuItem>
            )}
            <DropdownMenuItem
              onSelect={() =>
                void action(
                  () =>
                    api(
                      `${base}/${state.tab}/${row.id}`,
                      {
                        version: row.version,
                        status: row.status === "active" ? "paused" : "active",
                      },
                      "PATCH",
                    ),
                  m.notification_saved(),
                )
              }
            >
              {row.status === "active" ? <Pause /> : <Play />}
              {row.status === "active"
                ? m.notification_pause()
                : m.notification_enable()}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              variant="destructive"
              onSelect={() =>
                setConfirmation({
                  description: m.notification_archive_help(),
                  run: () =>
                    api(
                      `${base}/${state.tab}/${row.id}`,
                      { version: row.version, status: "archived" },
                      "PATCH",
                    ),
                  success: m.notification_saved(),
                })
              }
            >
              <Archive />
              {m.notification_archive()}
            </DropdownMenuItem>
          </>
        )}
        {row.status === "archived" && (
          <DropdownMenuItem disabled>
            {m.notification_archived()}
          </DropdownMenuItem>
        )}
        {state.tab === "deliveries" && (
          <>
            <DropdownMenuItem
              onSelect={() =>
                void action(
                  () => api(`${base}/deliveries/${row.id}`),
                  undefined,
                  (data) => openDialog({ kind: "delivery", data }),
                )
              }
            >
              <Eye />
              {m.notification_details()}
            </DropdownMenuItem>
            {["failed", "ambiguous"].includes(row.status) && (
              <DropdownMenuItem
                onSelect={() =>
                  setConfirmation({
                    description:
                      row.status === "ambiguous"
                        ? m.notification_duplicate_risk()
                        : m.notification_retry(),
                    run: () =>
                      api(`${base}/deliveries/${row.id}/retry`, {
                        idempotencyKey: crypto.randomUUID(),
                        acceptDuplicateRisk: row.status === "ambiguous",
                      }),
                    success: m.notification_queued(),
                  })
                }
              >
                <RotateCcw />
                {m.notification_retry()}
              </DropdownMenuItem>
            )}
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
  const actionsRef = useRef(rowActions);
  actionsRef.current = rowActions;
  const columns: any[] = useMemo(
    () => [
      state.tab === "deliveries"
        ? {
            id: "createdAt",
            header: m.notification_time(),
            accessorKey: "createdAt",
            meta: { align: "left" },
            cell: ({ row }: any) => (
              <div className="space-y-1">
                <p className="whitespace-nowrap text-sm">
                  {formatTime(row.original.createdAt)}
                </p>
                <p className="truncate text-xs text-muted-foreground">
                  {row.original.ruleName ?? m.notification_test_delivery()}
                </p>
              </div>
            ),
          }
        : {
            id: "name",
            header: m.notification_name(),
            accessorKey: "name",
            cell: ({ row }: any) => (
              <div className="flex min-w-0 items-center gap-3 py-1">
                {row.original.provider && (
                  <div className="flex size-9 shrink-0 items-center justify-center rounded-md bg-muted/60">
                    <ProviderIcon provider={row.original.provider} />
                  </div>
                )}
                <div className="min-w-0 space-y-1">
                  <p className="truncate font-medium" title={row.original.name}>
                    {row.original.name}
                  </p>
                  <p className="truncate text-xs text-muted-foreground">
                    {state.tab === "channels"
                      ? `${providerName(row.original.provider)} · ${row.original.provider === "webhook" || row.original.provider === "feishu" ? m.notification_configured_endpoint() : row.original.destination}`
                      : `${ruleKindLabel(row.original.config.kind)}${row.original.config.kind === "anomaly" && ["learning", "low_volume"].includes(row.original.lastState) ? ` · ${row.original.lastState === "learning" ? m.anomaly_state_learning() : m.anomaly_state_quiet()}` : ""}`}
                  </p>
                </div>
              </div>
            ),
          },
      ...(state.tab === "deliveries"
        ? [
            {
              id: "channel",
              header: m.notification_channels(),
              enableSorting: false,
              size: 180,
              meta: { align: "left" },
              cell: ({ row }: any) => (
                <div className="flex items-center gap-2">
                  <ProviderIcon provider={row.original.provider} />
                  <span className="truncate text-sm">
                    {row.original.channelName}
                  </span>
                </div>
              ),
            },
          ]
        : []),
      {
        id: "status",
        header: m.notification_status(),
        accessorKey: "status",
        size: 125,
        meta: { align: "left" },
        cell: ({ row }: any) => (
          <NotificationStatus status={row.original.status} />
        ),
      },
      ...(state.tab === "channels"
        ? [
            {
              id: "lastDelivery",
              header: m.notification_last_delivery(),
              enableSorting: false,
              size: 150,
              meta: { align: "left" },
              cell: ({ row }: any) => (
                <div className="space-y-1 text-xs">
                  <p className="whitespace-nowrap text-muted-foreground">
                    {row.original.lastDelivery
                      ? formatTime(row.original.lastDelivery)
                      : m.notification_never_sent()}
                  </p>
                  {row.original.lastDeliveryStatus && (
                    <NotificationStatus
                      status={row.original.lastDeliveryStatus}
                    />
                  )}
                </div>
              ),
            },
          ]
        : state.tab === "rules"
          ? [
              {
                id: "next",
                header: m.notification_next(),
                enableSorting: false,
                size: 160,
                meta: { align: "left" },
                cell: ({ row }: any) => (
                  <div className="space-y-1 text-xs">
                    <p className="whitespace-nowrap text-muted-foreground">
                      {row.original.nextRunAt
                        ? formatTime(row.original.nextRunAt)
                        : m.notification_unscheduled()}
                    </p>
                    <p className="text-muted-foreground">
                      {m.notification_site_count({
                        count: row.original.config.siteIds.length,
                      })}{" "}
                      ·{" "}
                      {m.notification_channel_count({
                        count: row.original.config.channelIds.length,
                      })}
                    </p>
                  </div>
                ),
              },
            ]
          : [
              {
                id: "attempts",
                header: m.notification_attempts(),
                enableSorting: false,
                size: 75,
                accessorKey: "attempts",
              },
            ]),
      {
        id: "actions",
        header: () => (
          <span className="sr-only">{m.notification_actions()}</span>
        ),
        enableSorting: false,
        size: 60,
        cell: ({ row }: any) => actionsRef.current(row.original),
      },
    ],
    [state.tab, getLocale()],
  );
  return (
    <SettingsSection
      title={m.notifications_title()}
      description={m.notifications_description()}
    >
      <div data-ui-density="compact" className="space-y-4 sm:space-y-5">
        <div className="flex items-center justify-between gap-3">
          <Tabs
            className="min-w-0"
            value={state.tab}
            onValueChange={(tab) => {
              setError("");
              resetSearchDraft("");
              void setState({
                tab: tab as typeof state.tab,
                page: 1,
                search: "",
                status: "",
                sort: null,
                direction: null,
              });
            }}
          >
            <TabsList className="max-w-full justify-start overflow-x-auto [scrollbar-width:none]">
              {Object.entries(tabLabels).map(([key, label]) => (
                <TabsTrigger key={key} value={key} className="shrink-0">
                  {label}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
          {state.tab !== "deliveries" && (
            <Button
              // Narrow screens keep the action beside the tabs as an icon button.
              className="max-sm:size-9 max-sm:p-0"
              aria-label={
                state.tab === "channels"
                  ? m.notification_add_channel()
                  : m.notification_add_rule()
              }
              onClick={(event) => {
                focusReturn.current = event.currentTarget;
                openDialog({
                  kind: state.tab === "channels" ? "channel" : "rule",
                });
              }}
            >
              <Plus className="size-4" />
              <span className="max-sm:sr-only">
                {state.tab === "channels"
                  ? m.notification_add_channel()
                  : m.notification_add_rule()}
              </span>
            </Button>
          )}
        </div>
        <div className="flex items-center gap-2">
          <div className="relative min-w-0 flex-1 sm:w-72 sm:flex-none">
            <Search
              className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
              aria-hidden
            />
            <Input
              aria-label={m.notification_search()}
              placeholder={m.notification_search()}
              value={searchDraft}
              onChange={(e) => setSearchDraft(e.target.value)}
              className="pl-9"
            />
          </div>
          <div className="w-32 shrink-0 sm:w-40">
            <NotificationSelect
              value={state.status || "all"}
              options={[
                { value: "all", label: m.notification_all_statuses() },
                ...(state.tab === "deliveries"
                  ? [
                      "queued",
                      "sending",
                      "accepted",
                      "retrying",
                      "failed",
                      "skipped",
                      "ambiguous",
                    ]
                  : state.tab === "rules"
                    ? ["draft", "active", "paused", "archived"]
                    : ["active", "paused", "archived"]
                ).map((value) => ({
                  value,
                  label: labels[value as keyof typeof labels],
                })),
              ]}
              onChange={(status) =>
                void setState({
                  status: status === "all" ? "" : status,
                  page: 1,
                })
              }
            />
          </div>
        </div>
        <Feedback error={error} />
        {query.isPending ? (
          <Skeleton className="h-48" />
        ) : query.error ? (
          <ErrorState error={query.error} retry={() => void query.refetch()} />
        ) : (
          <>
            <DataTable
              data={query.data.rows}
              columns={columns}
              label={tabLabels[state.tab]}
              empty={
                state.search
                  ? m.notification_no_matches()
                  : m.notification_empty()
              }
              minWidth={state.tab === "deliveries" ? 680 : 600}
              manualSorting
              sorting={[{ id: state.sort, desc: state.direction === "desc" }]}
              onSortingChange={(updater) => {
                const next =
                  typeof updater === "function"
                    ? updater([
                        { id: state.sort, desc: state.direction === "desc" },
                      ])
                    : updater;
                void setState({
                  sort: (next[0]?.id ?? null) as typeof state.sort | null,
                  direction: next[0] ? (next[0].desc ? "desc" : "asc") : null,
                  page: 1,
                });
              }}
            />
            <DataTablePagination
              page={state.page}
              pageSize={25}
              total={query.data.total}
              pending={query.isFetching}
              onPageChange={(page) => void setState({ page })}
            />
          </>
        )}
      </div>
      <Dialog
        open={!!dialog}
        onOpenChange={(open) => {
          if (!busy && !formPending && !open) {
            setDialog(null);
            setError("");
          }
        }}
      >
        <DialogContent
          data-ui-density="compact"
          className={`flex max-h-[90dvh] flex-col gap-0 overflow-hidden p-0 ${dialogContent?.kind === "rule" ? "sm:max-w-[640px]" : "sm:max-w-[560px]"}`}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            focusReturn.current?.focus();
          }}
        >
          <DialogHeader className="shrink-0 gap-1.5 px-4 pb-3 pt-4 sm:px-6 sm:pb-4 sm:pt-6">
            <DialogTitle>
              {dialogContent?.kind === "channel"
                ? dialogContent.data
                  ? m.notification_edit_channel()
                  : m.notification_add_channel()
                : dialogContent?.kind === "rule"
                  ? dialogContent.data
                    ? m.notification_edit_rule()
                    : m.notification_add_rule()
                  : dialogContent?.kind === "preview"
                    ? m.notification_preview()
                    : m.notification_details()}
            </DialogTitle>
            <DialogDescription className="text-xs leading-5">
              {dialogContent?.kind === "channel"
                ? m.notification_channel_help()
                : dialogContent?.kind === "rule"
                  ? m.notification_rule_help()
                  : dialogContent?.kind === "preview"
                    ? m.notification_preview_help()
                    : m.notification_delivery_help()}
            </DialogDescription>
          </DialogHeader>
          {dialogContent?.kind === "channel" && (
            <ChannelForm
              key={dialogContent.instance}
              teamId={teamId}
              sites={sites}
              channel={dialogContent.data}
              onPending={setFormPending}
              onSaved={saved}
              onCancel={() => setDialog(null)}
            />
          )}
          {dialogContent?.kind === "rule" &&
            (channels.error ? (
              <ErrorState
                error={channels.error}
                retry={() => void channels.refetch()}
              />
            ) : channels.isPending ? (
              <Skeleton className="m-6 h-48" />
            ) : (
              <RuleForm
                key={dialogContent.instance}
                teamId={teamId}
                sites={sites}
                channels={channels.data ?? []}
                rule={dialogContent.data}
                onPending={setFormPending}
                onSaved={saved}
                onCancel={() => setDialog(null)}
              />
            ))}
          {dialogContent?.kind === "preview" && (
            <>
              <div className="space-y-5 overflow-y-auto px-6 pb-6 pt-2">
                <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-xs">
                  <dt className="text-muted-foreground">
                    {m.notification_destination()}
                  </dt>
                  <dd className="min-w-0 break-words">
                    {dialogContent.data.destinations
                      .map((c: any) => c.name)
                      .join(", ")}
                  </dd>
                  <dt className="text-muted-foreground">
                    {m.notification_expires()}
                  </dt>
                  <dd>{formatTime(dialogContent.data.expiresAt)}</dd>
                </dl>
                <div className="rounded-md bg-muted/50 p-4">
                  <h3 className="mb-3 text-sm font-medium">
                    {dialogContent.data.message.title}
                  </h3>
                  <p className="whitespace-pre-wrap break-words text-sm leading-6">
                    {dialogContent.data.message.text}
                  </p>
                </div>
                <Feedback error={error} />
              </div>
              <div className="flex shrink-0 justify-end gap-2 border-t border-border px-6 py-4">
                <Button
                  variant="outline"
                  disabled={busy}
                  onClick={() => setDialog(null)}
                >
                  {m.notification_cancel()}
                </Button>
                <Button
                  disabled={busy}
                  onClick={() =>
                    void action(
                      () =>
                        api(`${base}/send`, {
                          previewId: dialogContent.data.id,
                          idempotencyKey: dialogContent.data.id,
                        }),
                      m.notification_queued(),
                      () => setDialog(null),
                    )
                  }
                >
                  <Send className="size-4" />
                  {m.notification_send()}
                </Button>
              </div>
            </>
          )}
          {dialogContent?.kind === "delivery" && (
            <>
              <div className="space-y-5 overflow-y-auto px-6 pb-6 pt-2">
                <dl className="grid grid-cols-[auto_1fr] gap-x-5 gap-y-3 text-sm">
                  <dt className="text-muted-foreground">
                    {m.notification_status()}
                  </dt>
                  <dd>
                    <NotificationStatus status={delivery.status} />
                  </dd>
                  <dt className="text-muted-foreground">
                    {m.notification_channels()}
                  </dt>
                  <dd>{delivery.channelName}</dd>
                  <dt className="text-muted-foreground">
                    {m.notification_attempts()}
                  </dt>
                  <dd>{delivery.attempts}</dd>
                  <dt className="text-muted-foreground">
                    {m.notification_time()}
                  </dt>
                  <dd>{formatTime(delivery.createdAt)}</dd>
                  {delivery.errorCode && delivery.status !== "sending" && (
                    <>
                      <dt className="text-muted-foreground">
                        {m.notification_error()}
                      </dt>
                      <dd className="break-words">
                        {notificationError(delivery.errorCode, delivery.status)}
                      </dd>
                    </>
                  )}
                </dl>
                {delivery.payload && (
                  <div className="rounded-md bg-muted/50 p-4">
                    <h3 className="mb-3 text-sm font-medium">
                      {delivery.payload.title}
                    </h3>
                    <p className="whitespace-pre-wrap break-words text-sm leading-6">
                      {delivery.payload.text}
                    </p>
                  </div>
                )}
              </div>
              <div className="flex shrink-0 justify-end gap-2 border-t border-border px-6 py-4">
                {delivery.payload && (
                  <Button asChild variant="outline">
                    <a
                      href={delivery.payload.reportUrl}
                      target="_blank"
                      rel="noreferrer"
                    >
                      {m.notification_details()}
                      <ExternalLink className="size-4" />
                    </a>
                  </Button>
                )}
                <Button variant="outline" onClick={() => setDialog(null)}>
                  {m.close_3fd47e()}
                </Button>
              </div>
            </>
          )}
        </DialogContent>
      </Dialog>
      <Dialog
        open={!!confirmation}
        onOpenChange={(open) => {
          if (!open && !busy) setConfirmation(null);
        }}
      >
        <DialogContent
          data-ui-density="compact"
          className="gap-0 overflow-hidden p-0 sm:max-w-[420px]"
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            focusReturn.current?.focus();
          }}
        >
          <DialogHeader className="gap-3 px-6 pb-6 pt-6">
            <DialogTitle>{m.notification_confirm()}</DialogTitle>
            <DialogDescription className="leading-6">
              {confirmation?.description}
            </DialogDescription>
            <Feedback error={error} />
          </DialogHeader>
          <div className="flex justify-end gap-2 border-t border-border px-6 py-4">
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => setConfirmation(null)}
            >
              {m.notification_cancel()}
            </Button>
            <Button
              disabled={busy}
              onClick={() =>
                confirmation &&
                void action(confirmation.run, confirmation.success, () =>
                  setConfirmation(null),
                )
              }
            >
              {m.notification_confirm()}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </SettingsSection>
  );
}

export function TeamAgents({ teamId }: { teamId: string }) {
  const [state, setState] = useAgentQuery(),
    client = useQueryClient(),
    query = useQuery({
      queryKey: ["team-mcp-grants", teamId, state],
      queryFn: () =>
        api<{ rows: any[]; total: number }>(
          `/api/teams/${teamId}/mcp/grants?` +
            new URLSearchParams({
              search: state.search,
              sort: state.sort,
              direction: state.direction,
              limit: "25",
              offset: String((state.page - 1) * 25),
            }),
        ),
    }),
    [confirm, setConfirm] = useState<any>(null),
    [pending, setPending] = useState(false),
    [error, setError] = useState("");
  return (
    <SettingsSection
      title={m.notification_agents()}
      description={m.notification_agents_help()}
    >
      <Input
        className="mb-4 max-w-sm"
        aria-label={m.notification_search()}
        placeholder={m.notification_search()}
        value={state.search}
        onChange={(e) => void setState({ search: e.target.value, page: 1 })}
      />
      {query.isPending ? (
        <Skeleton className="h-48" />
      ) : query.error ? (
        <ErrorState error={query.error} retry={() => void query.refetch()} />
      ) : (
        <>
          <DataTable
            data={query.data.rows}
            manualSorting
            sorting={[{ id: state.sort, desc: state.direction === "desc" }]}
            onSortingChange={(updater) => {
              const next =
                typeof updater === "function"
                  ? updater([
                      { id: state.sort, desc: state.direction === "desc" },
                    ])
                  : updater;
              void setState({
                sort: (next[0]?.id ?? "createdAt") as typeof state.sort,
                direction: next[0]?.desc ? "desc" : "asc",
                page: 1,
              });
            }}
            label={m.notification_agents()}
            minWidth={750}
            columns={[
              {
                id: "name",
                header: m.notification_name(),
                accessorKey: "clientName",
                cell: ({ row }) => (
                  <div className="space-y-1">
                    <p className="truncate font-medium">
                      {row.original.clientName}
                    </p>
                    <p className="break-all text-xs text-muted-foreground">
                      {m.notification_grantor()}: {row.original.grantorName}
                    </p>
                    <p className="break-all text-xs text-muted-foreground">
                      {row.original.sites.map((s: any) => s.name).join(", ")}
                    </p>
                  </div>
                ),
              },
              {
                id: "scopes",
                header: m.notification_grant_scopes(),
                enableSorting: false,
                size: 230,
                cell: ({ row }) => (
                  <div className="space-y-1 text-xs text-left">
                    {row.original.scopes.map((s: string) => (
                      <p key={s} className="break-all">
                        {s}
                      </p>
                    ))}
                    <p>
                      {row.original.channelIds === "*"
                        ? m.notification_all_channels()
                        : row.original.channels
                            .map((c: any) => c.name)
                            .join(", ")}
                    </p>
                  </div>
                ),
              },
              {
                id: "expiresAt",
                header: m.notification_expires(),
                accessorKey: "expiresAt",
                size: 140,
                cell: ({ row }) => (
                  <span className="text-xs">
                    {formatTime(row.original.expiresAt)}
                  </span>
                ),
              },
              {
                id: "lastUsedAt",
                header: m.notification_last_used(),
                accessorKey: "lastUsedAt",
                size: 140,
                cell: ({ row }) => (
                  <span className="text-xs">
                    {formatTime(row.original.lastUsedAt)}
                  </span>
                ),
              },
              {
                id: "actions",
                header: m.notification_actions(),
                enableSorting: false,
                size: 100,
                cell: ({ row }) =>
                  row.original.revokedAt ? (
                    <span className="text-xs">{m.notification_revoked()}</span>
                  ) : (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        setError("");
                        setConfirm(row.original);
                      }}
                    >
                      {m.notification_revoke()}
                    </Button>
                  ),
              },
            ]}
          />
          <div className="mt-4">
            <DataTablePagination
              page={state.page}
              pageSize={25}
              total={query.data.total}
              pending={query.isFetching}
              onPageChange={(page) => void setState({ page })}
            />
          </div>
        </>
      )}
      <Dialog
        open={!!confirm}
        onOpenChange={(open) => {
          if (!open && !pending) setConfirm(null);
        }}
      >
        <DialogContent className="gap-0 overflow-hidden p-0 sm:max-w-[420px]">
          <DialogHeader className="gap-3 px-6 pb-6 pt-6">
            <DialogTitle>{m.notification_revoke()}</DialogTitle>
            <DialogDescription className="leading-6">
              {m.notification_agents_help()}
            </DialogDescription>
            <Feedback error={error} />
          </DialogHeader>
          <div className="flex justify-end gap-2 border-t border-border px-6 py-4">
            <Button
              variant="outline"
              disabled={pending}
              onClick={() => setConfirm(null)}
            >
              {m.notification_cancel()}
            </Button>
            <Button
              disabled={pending}
              onClick={async () => {
                setPending(true);
                setError("");
                try {
                  await api(
                    `/api/teams/${teamId}/mcp/grants/${confirm.id}`,
                    undefined,
                    "DELETE",
                  );
                  toast.success(m.notification_revoked());
                  setConfirm(null);
                  await client.invalidateQueries({
                    queryKey: ["team-mcp-grants", teamId],
                  });
                  await client.invalidateQueries({
                    queryKey: ["notifications", teamId],
                  });
                } catch (e) {
                  setError(message(e));
                  toast.error(message(e));
                } finally {
                  setPending(false);
                }
              }}
            >
              {m.notification_confirm()}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </SettingsSection>
  );
}
