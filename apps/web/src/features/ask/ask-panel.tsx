import * as m from "@evumi/i18n/messages";
import { Suspense, useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, ChevronRight, CircleAlert, LoaderCircle, RotateCcw, Sparkles, Square } from "lucide-react";
import type { DashboardFilter, Site } from "@evumi/shared";
import { Sparkline, formatNumber } from "@evumi/ui";
import { Button } from "@evumi/ui/components/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@evumi/ui/components/dialog";
import { Textarea } from "@evumi/ui/components/textarea";
import { ApiError, api } from "../../lib/api";
import { safeDateSelection, safeReportRange, type DateSelection } from "../../lib/report-range";
import {
  abortAskTurn,
  applyAskEvent,
  askDashboardLabel,
  askErrorKind,
  askRequestMessages,
  createTurnId,
  finishAskStream,
  formatSeriesPointLabel,
  settleRunningSteps,
  type AskAssistantTurn,
  type AskStep,
  type AskTurn,
} from "./ask-state";
import { streamAsk, type AskStatus, type TeamAi } from "./ask-api";
import { preloadableLazy } from "../../lib/preloadable-lazy";

const LazyAskMarkdown = preloadableLazy(() => import("./ask-markdown").then((mod) => mod.AskMarkdown));

export const askStatusKey = (siteId: string) => ["ask-status", siteId] as const;

const errorText = (kind: ReturnType<typeof askErrorKind>) => ({
  not_configured: m.ask_error_not_configured(),
  disabled: m.ask_error_disabled(),
  rate_limited: m.ask_error_rate_limited(),
  daily_limit: m.ask_error_daily_limit(),
  provider_auth: m.ask_error_provider_auth(),
  provider_rate_limited: m.ask_error_provider_rate_limited(),
  refused: m.ask_error_refused(),
  truncated: m.ask_error_truncated(),
  timeout: m.ask_error_timeout(),
  tool_limit: m.ask_error_tool_limit(),
  provider: m.ask_error_provider(),
  generic: m.ask_error_generic(),
})[kind];

function toolLabel(name: string): string {
  switch (name) {
    case "get_site_overview": return m.ask_tool_get_site_overview();
    case "query_analytics": return m.ask_tool_query_analytics();
    case "compare_analytics": return m.ask_tool_compare_analytics();
    case "list_dimension_values": return m.ask_tool_list_dimension_values();
    case "get_site_metadata": return m.ask_tool_get_site_metadata();
    case "list_annotations": return m.ask_tool_list_annotations();
    case "query_goals": return m.ask_tool_query_goals();
    case "query_funnel": return m.ask_tool_query_funnel();
    case "query_journey": return m.ask_tool_query_journey();
    case "query_retention": return m.ask_tool_query_retention();
    case "query_web_vitals": return m.ask_tool_query_web_vitals();
    case "query_errors": return m.ask_tool_query_errors();
    case "query_bots": return m.ask_tool_query_bots();
    case "query_seo": return m.ask_tool_query_seo();
    default: return name;
  }
}

/** The header button and its side panel. Rendered for signed-in members of a site, never on public share pages. */
export function AskControl({ site, selection, filters }: { site: Site; selection: DateSelection; filters: DashboardFilter[] }) {
  const status = useQuery({ queryKey: askStatusKey(site.id), queryFn: ({ signal }) => api<AskStatus>(`/api/sites/${site.id}/ask`, undefined, "GET", signal), retry: false, staleTime: 5 * 60_000 });
  const [open, setOpen] = useState(false);
  const data = status.data;
  // Not configured: nothing to offer. Turned off for the team: only someone who can turn it on sees the button.
  if (!data || !data.configured || (!data.teamEnabled && !data.canManage)) return null;
  return <Dialog open={open} onOpenChange={(next) => { if (next) void LazyAskMarkdown.preload().catch(() => {}); setOpen(next); }}>
    <DialogTrigger asChild>
      <Button
        variant="ghost"
        size="36"
        className="gap-1 px-2 sm:px-2.5"
        aria-label={m.ask_title()}
        onMouseEnter={() => void LazyAskMarkdown.preload().catch(() => {})}
        onFocus={() => void LazyAskMarkdown.preload().catch(() => {})}
      >
        <Sparkles className="size-4 text-primary" /><span className="hidden sm:inline">{m.ask_button()}</span>
      </Button>
    </DialogTrigger>
    <DialogContent
      className="dialog-content-plain top-auto bottom-0 left-0 flex h-[85dvh] max-w-none translate-x-0 translate-y-0 flex-col gap-0 rounded-t-lg border-t border-border bg-background p-0 sm:top-0 sm:right-0 sm:bottom-auto sm:left-auto sm:h-dvh sm:w-[30rem] sm:max-w-none sm:rounded-none sm:border-t-0 sm:border-l"
      onOpenAutoFocus={event => { event.preventDefault(); document.getElementById("ask-input")?.focus(); }}>
      <AskPanel key={site.id} site={site} status={data} selection={selection} filters={filters} />
    </DialogContent>
  </Dialog>;
}

function AskPanel({ site, status, selection, filters }: { site: Site; status: AskStatus; selection: DateSelection; filters: DashboardFilter[] }) {
  const [turns, setTurns] = useState<AskTurn[]>([]);
  const [draft, setDraft] = useState("");
  const [refusal, setRefusal] = useState("");
  const controller = useRef<AbortController | null>(null);
  const inFlightRef = useRef(false);
  const pinnedToBottomRef = useRef(true);
  const turnsRef = useRef(turns);
  turnsRef.current = turns;
  const log = useRef<HTMLDivElement>(null);
  const streaming = turns.at(-1)?.role === "assistant" && (turns.at(-1) as AskAssistantTurn).status === "streaming";
  const enabled = status.teamEnabled;

  useEffect(() => () => controller.current?.abort(), []);
  useEffect(() => {
    const el = log.current;
    if (el && pinnedToBottomRef.current) el.scrollTo({ top: el.scrollHeight });
  }, [turns]);

  function onLogScroll() {
    const el = log.current;
    if (!el) return;
    pinnedToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
  }

  async function ask(text: string, base: AskTurn[] = turnsRef.current) {
    const question = text.trim();
    if (!question || inFlightRef.current || streaming) return;
    inFlightRef.current = true;
    pinnedToBottomRef.current = true;
    setRefusal("");
    const id = createTurnId();
    const history: AskTurn[] = [...base, { id, role: "user", text: question }];
    const answerId = createTurnId();
    setTurns([...history, { id: answerId, role: "assistant", text: "", steps: [], status: "streaming" }]);
    setDraft("");
    const abort = new AbortController();
    controller.current = abort;
    const now = Date.now(), tz = site.timezone, effective = safeDateSelection(selection, now, tz), range = safeReportRange(effective, now, tz);
    const label = askDashboardLabel(effective.period);
    const context = {
      start: range.start,
      end: range.end,
      ...(label ? { label } : {}),
      ...(filters.length && JSON.stringify(filters).length < 2800 ? { filters } : {}),
    };
    const update = (change: (turn: AskAssistantTurn) => AskAssistantTurn) =>
      setTurns(current => current.map(turn => turn.id === answerId && turn.role === "assistant" ? change(turn) : turn));
    let receivedDone = false;
    try {
      await streamAsk(site.id, { messages: askRequestMessages(history), context }, abort.signal, event => {
        if (event.type === "done") receivedDone = true;
        update(turn => applyAskEvent(turn, event));
      });
      update(turn => finishAskStream(turn, receivedDone));
    } catch (error) {
      if (abort.signal.aborted) {
        update(turn => abortAskTurn(turn));
        return;
      }
      if (error instanceof ApiError) {
        // A refusal before the answer starts: show it above the input and give the question back.
        setTurns(history.slice(0, -1));
        setDraft(question);
        const kind = askErrorKind(error.code);
        setRefusal(kind === "generic" ? error.message : errorText(kind));
      } else {
        update(turn => ({
          ...turn,
          steps: settleRunningSteps(turn.steps, "failed"),
          status: "error",
          error: { code: "generic", message: "" },
        }));
      }
    } finally {
      inFlightRef.current = false;
      if (controller.current === abort) controller.current = null;
    }
  }

  function retryLatestTurn() {
    const current = turnsRef.current;
    const last = current.at(-1);
    const prev = current.at(-2);
    if (last?.role === "assistant" && (last.status === "error" || last.status === "stopped") && prev?.role === "user") {
      void ask(prev.text, current.slice(0, -2));
    }
  }

  const onSubmit = (event: FormEvent) => { event.preventDefault(); void ask(draft); };
  const onKey = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void ask(draft); }
  };
  const starters = [m.ask_starter_change(), m.ask_starter_sources(), m.ask_starter_growth(), m.ask_starter_goals()];

  return <>
    <div className="flex items-start justify-between gap-3 border-b border-border px-4 py-3 pr-14">
      <div className="min-w-0">
        <DialogTitle className="flex items-center gap-2 text-base"><Sparkles className="size-4 shrink-0 text-primary" />{m.ask_title()}</DialogTitle>
        <DialogDescription className="mt-1 text-xs leading-5">{m.ask_privacy({ provider: status.provider ?? "", model: status.model ?? "" })}</DialogDescription>
      </div>
      {turns.length > 0 && <Button variant="ghost" size="32" className="shrink-0" disabled={streaming} onClick={() => { setTurns([]); setRefusal(""); }} iconLeft={<RotateCcw />}>
        <span className="hidden sm:inline">{m.ask_new()}</span><span className="sr-only sm:hidden">{m.ask_new()}</span>
      </Button>}
    </div>
    <div ref={log} onScroll={onLogScroll} role="log" aria-label={m.ask_conversation()} aria-live="polite" className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-4">
      {!enabled ? <TeamOff site={site} status={status} />
        : turns.length === 0 ? <div className="space-y-3">
          <p className="text-sm text-muted-foreground">{m.ask_starters()}</p>
          <ul className="space-y-2">{starters.map(text => <li key={text}>
            <Button variant="outline" className="h-auto min-h-9 w-full justify-start whitespace-normal py-2 text-left font-normal" onClick={() => void ask(text)}>{text}</Button>
          </li>)}</ul>
        </div>
        : turns.map((turn, index) => turn.role === "user"
          ? <div key={turn.id} className="ml-8 rounded-md bg-muted px-3 py-2 text-sm whitespace-pre-wrap break-words">{turn.text}</div>
          : <AssistantTurn
              key={turn.id}
              turn={turn}
              timezone={site.timezone}
              onRetry={index === turns.length - 1 && (turn.status === "error" || turn.status === "stopped") ? retryLatestTurn : undefined}
            />)}
    </div>
    <form onSubmit={onSubmit} className="space-y-2 border-t border-border px-4 py-3">
      {refusal && <p role="alert" className="flex items-start gap-2 text-sm text-destructive"><CircleAlert className="mt-0.5 size-4 shrink-0" />{refusal}</p>}
      <div className="flex items-end gap-2">
        <Textarea id="ask-input" value={draft} onChange={event => setDraft(event.target.value)} onKeyDown={onKey} disabled={!enabled} rows={2} maxLength={4000}
          aria-label={m.ask_title()} placeholder={m.ask_placeholder({ domain: site.domain })} className="max-h-40 min-h-12 flex-1 resize-none text-sm" />
        {streaming
          ? <Button type="button" variant="outline" size="40" className="shrink-0" onClick={() => controller.current?.abort()} iconLeft={<Square className="fill-current" />}>{m.ask_stop()}</Button>
          : <Button type="submit" size="40" className="shrink-0" disabled={!enabled || !draft.trim()}>{m.ask_send()}</Button>}
      </div>
      <p className="text-xs leading-5 text-muted-foreground">{m.ask_disclaimer()}</p>
    </form>
  </>;
}

function TeamOff({ site, status }: { site: Site; status: AskStatus }) {
  const client = useQueryClient();
  const enable = useMutation({
    mutationFn: () => api<TeamAi>(`/api/teams/${status.teamId}/ai`, { enabled: true }, "PUT"),
    onSuccess: () => client.invalidateQueries({ queryKey: askStatusKey(site.id) }),
  });
  return <div className="space-y-3 text-sm">
    <p className="text-muted-foreground">{status.canManage ? m.ask_error_disabled_admin() : m.ask_error_disabled()}</p>
    {status.canManage && <Button disabled={enable.isPending} aria-busy={enable.isPending} iconLeft={enable.isPending ? <LoaderCircle className="animate-spin" /> : undefined} onClick={() => enable.mutate()}>{m.ask_enable_team()}</Button>}
    {enable.error && <p role="alert" className="text-destructive">{enable.error.message}</p>}
  </div>;
}

function AssistantTurn({ turn, timezone, onRetry }: { turn: AskAssistantTurn; timezone: string; onRetry?: () => void }) {
  const views = turn.steps.filter(step => step.view);
  const kind = turn.error ? askErrorKind(turn.error.code) : undefined;
  return <div className="space-y-2" aria-busy={turn.status === "streaming"}>
    {turn.steps.length > 0 && <QueriesUsed steps={turn.steps} />}
    {views.map((step, index) => <StepView key={`${step.id}-${index}`} step={step} timezone={timezone} />)}
    {turn.text ? <Suspense fallback={<p className="whitespace-pre-wrap break-words text-sm leading-6">{turn.text}</p>}><LazyAskMarkdown text={turn.text} /></Suspense>
      : turn.status === "streaming" ? <p className="flex items-center gap-2 text-sm text-muted-foreground"><LoaderCircle className="size-4 animate-spin" />{m.ask_working()}</p> : null}
    {turn.budgetReached && turn.status === "done" && (
      <p className="text-xs leading-5 text-muted-foreground">{m.ask_budget_reached()}</p>
    )}
    {turn.status === "stopped" && <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
      <span>{m.ask_step_aborted()}</span>
      {onRetry && <Button variant="outline" size="32" onClick={onRetry}>{m.ask_retry()}</Button>}
    </div>}
    {turn.status === "error" && turn.error?.code !== "ai_aborted" && <div role="alert" className="flex flex-wrap items-center gap-2 text-sm text-destructive">
      <span className="flex items-start gap-2"><CircleAlert className="mt-0.5 size-4 shrink-0" />{errorText(kind!)}</span>
      {onRetry && <Button variant="outline" size="32" onClick={onRetry}>{m.ask_retry()}</Button>}
    </div>}
  </div>;
}

function QueriesUsed({ steps }: { steps: AskStep[] }) {
  return <details className="group rounded-md bg-muted/60 text-xs">
    <summary className="flex min-h-9 cursor-pointer list-none items-center gap-1.5 px-3 py-1.5 text-muted-foreground [&::-webkit-details-marker]:hidden">
      <ChevronRight className="size-3.5 transition-transform group-open:rotate-90" />{m.ask_queries_used({ count: steps.length })}
    </summary>
    <ol className="space-y-2 px-3 pb-3">
      {steps.map((step, index) => <li key={`${step.id}-${index}`} className="space-y-1">
        <div className="flex items-center gap-1.5 font-medium">
          {step.status === "running"
            ? <LoaderCircle className="size-3.5 animate-spin" />
            : step.status === "ok"
              ? <Check className="size-3.5 text-primary" />
              : step.status === "aborted"
                ? <Square className="size-3 text-muted-foreground" />
                : <CircleAlert className="size-3.5 text-destructive" />}
          <span>{toolLabel(step.name)}</span>
          <span className="font-normal text-muted-foreground">
            {step.status === "running"
              ? m.ask_step_running()
              : step.status === "ok"
                ? m.ask_step_done({ ms: step.ms ?? 0 })
                : step.status === "aborted"
                  ? m.ask_step_aborted()
                  : m.ask_step_failed()}
          </span>
        </div>
        <pre className="max-h-32 overflow-auto whitespace-pre-wrap break-all rounded-sm bg-background p-2 text-[11px] leading-4">{JSON.stringify(step.input ?? {}, null, 1).slice(0, 1200)}</pre>
      </li>)}
    </ol>
  </details>;
}

function cellText(value: string | number | null) {
  return value === null ? "—" : typeof value === "number" ? formatNumber(value) : value;
}
function StepView({ step, timezone }: { step: AskStep; timezone: string }) {
  const { table, series } = step.view!;
  return <div className="space-y-2 rounded-md border border-border/60 p-2">
    {series && series.points.length > 1 && <figure className="space-y-1">
      <figcaption className="text-xs text-muted-foreground">
        {m.ask_series_label({ metric: series.metric })} · {formatSeriesPointLabel(series.points[0]!.x, timezone)} – {formatSeriesPointLabel(series.points.at(-1)!.x, timezone)} ({timezone})
      </figcaption>
      <div aria-hidden="true"><Sparkline data={series.points.map(point => ({ hour: point.x, visitors: point.y }))} /></div>
    </figure>}
    {table && <div className="max-w-full overflow-x-auto">
      <table className="w-full border-collapse text-xs">
        <thead><tr>{table.columns.map(column => <th key={column} scope="col" className="border-b border-border px-2 py-1 text-left font-medium text-muted-foreground">{column}</th>)}</tr></thead>
        <tbody>{table.rows.map((row, r) => <tr key={r}>{row.map((value, c) => <td key={c} className={`max-w-48 truncate border-b border-border/50 px-2 py-1 ${typeof value === "number" ? "text-right tabular-nums" : ""}`} title={typeof value === "string" ? value : undefined}>{cellText(value)}</td>)}</tr>)}</tbody>
      </table>
      {table.total > table.rows.length && <p className="px-2 pt-1 text-xs text-muted-foreground">{m.ask_rows_shown({ shown: table.rows.length, total: table.total })}</p>}
    </div>}
  </div>;
}
