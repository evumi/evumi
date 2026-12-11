import * as m from "@evumi/i18n/messages";
import { useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { Bookmark, X } from "lucide-react";
import { Button } from "@evumi/ui/components/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@evumi/ui/components/dialog";
import { DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel } from "@evumi/ui/components/dropdown-menu";
import { Input } from "@evumi/ui/components/input";
import { Label } from "@evumi/ui/components/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@evumi/ui/components/select";
import { Textarea } from "@evumi/ui/components/textarea";
import {
  boardBreakdownLimits, boardLimits, boardMetrics, boardWidgetKinds, dimensions, isBoardSiteWidget, isSegmentFilter, maxReportFilters,
  type BoardMetric, type BoardVisibility, type BoardWidget, type BoardWidgetKind, type DashboardFilter, type Funnel, type ReportDimension,
  type SegmentFilter, type Site,
} from "@evumi/shared";
import { api } from "../../lib/api";
import type { DateSelection } from "../../lib/report-range";
import { FilterButton, FilterChips } from "../reports/filters";
import { dimensionLabel } from "../reports/report-rows";
import { applySegment, expandedFilterCount, useSegments } from "../reports/segments";
import { newWidget } from "./layout";
import { metricLabel, widgetKindLabel, widgetTitle } from "./widgets";

const rowChoices = [5, boardBreakdownLimits.default, 15, boardBreakdownLimits.max];
const CUSTOM_PROPERTY = "prop";
const NONE = "none";
/** Stands in while no site is chosen; useSegments never loads for it. */
const noSite = { id: "", publicAccess: true } as Site;

/** Saved segments this board's readers can apply: a shared board never carries a personal one. */
function useBoardSegments(site: Site | undefined, visibility: BoardVisibility, enabled: boolean) {
  const query = useSegments(site ?? noSite, enabled && !!site);
  return { ...query, data: query.data?.filter((segment) => visibility === "personal" || segment.type === "site") };
}

function SegmentItems({ site, visibility, filters, onChange }: { site: Site; visibility: BoardVisibility; filters: DashboardFilter[]; onChange: (filters: DashboardFilter[]) => void }) {
  const segments = useBoardSegments(site, visibility, true);
  const applied = new Set(filters.filter(isSegmentFilter).map((f) => f.values[0]));
  return <DropdownMenuGroup aria-label={m.segments_title()}>
    <DropdownMenuLabel className="px-2 pt-1.5 pb-1 text-xs font-normal text-muted-foreground">{m.segments_title()}</DropdownMenuLabel>
    {segments.data?.map((segment) => <DropdownMenuItem key={segment.id} disabled={applied.has(segment.id)} className="min-h-11 gap-2 sm:min-h-9"
      onSelect={() => onChange(applySegment(filters, segment))}>
      <span className="min-w-0 flex-1 truncate">{segment.name}</span>
    </DropdownMenuItem>)}
    {!segments.data?.length && <DropdownMenuItem disabled className="text-xs">
      {segments.isPending ? m.loading_21bd73() : segments.error ? m.segments_could_not_load() : m.segments_empty()}
    </DropdownMenuItem>}
  </DropdownMenuGroup>;
}

function SegmentChip({ site, visibility, filter, onRemove }: { site: Site; visibility: BoardVisibility; filter: SegmentFilter; onRemove: () => void }) {
  const segments = useBoardSegments(site, visibility, true);
  const segment = segments.data?.find((s) => s.id === filter.values[0]), missing = segments.isSuccess && !segment;
  const name = segment?.name ?? (missing ? m.segments_unavailable() : "…");
  return <div className="inline-flex max-w-full items-center overflow-hidden rounded-md border border-border" title={missing ? m.segments_unavailable_help() : undefined}>
    <span className="inline-flex min-w-0 items-center gap-1.5 px-2 text-xs">
      <Bookmark aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
      <span className={`truncate ${missing ? "text-destructive" : ""}`}>{missing ? name : `${m.segments_chip_label()} ${name}`}</span>
    </span>
    <Button type="button" variant="ghost" size="icon" className="size-8 shrink-0 rounded-none" aria-label={m.segments_remove_value({ p0: name })} onClick={onRemove}>
      <X className="size-3" />
    </Button>
  </div>;
}

/**
 * Adds a widget or changes one. The draft is only handed back on Save; the board itself is
 * saved separately, so cancelling here or leaving edit mode loses nothing that was stored.
 */
export function WidgetEditor({ initial, id, sites, visibility, selection, onSave, onClose }: {
  /** The widget to change; absent when adding. */
  initial?: BoardWidget;
  /** The ID a new widget gets. */
  id: string;
  /** Sites of this team the writer may open. */
  sites: Site[];
  visibility: BoardVisibility;
  selection: DateSelection;
  onSave: (widget: BoardWidget) => void;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState<BoardWidget>(() => initial ?? newWidget("metric", id, sites[0]?.id ?? ""));
  const [property, setProperty] = useState(initial?.kind === "breakdown" && initial.dimension.startsWith("prop:") ? initial.dimension.slice(5) : "");
  const [customProperty, setCustomProperty] = useState(initial?.kind === "breakdown" && initial.dimension.startsWith("prop:"));
  const [error, setError] = useState("");
  const site = isBoardSiteWidget(draft) ? sites.find((s) => s.id === draft.siteId) : undefined;
  const funnels = useQuery({
    queryKey: ["funnels", site?.id],
    queryFn: () => api<Funnel[]>(`/api/sites/${site!.id}/funnels`),
    enabled: draft.kind === "funnel" && !!site,
  });
  const segments = useBoardSegments(site, visibility, isBoardSiteWidget(draft) && draft.filters.some(isSegmentFilter)).data;
  const change = (next: BoardWidget) => { setDraft(next); setError(""); };
  const setKind = (kind: BoardWidgetKind) => {
    const next = newWidget(kind, draft.id, isBoardSiteWidget(draft) ? draft.siteId : sites[0]?.id ?? "");
    change({ ...next, title: draft.title, ...(isBoardSiteWidget(next) && isBoardSiteWidget(draft) ? { filters: draft.filters } : {}) } as BoardWidget);
    setCustomProperty(false);
  };
  const setSite = (siteId: string) => {
    if (!isBoardSiteWidget(draft)) return;
    // Filters, segments and funnels belong to a site: a different site starts without them.
    change({ ...draft, siteId, filters: [], ...(draft.kind === "funnel" ? { funnelId: "" } : {}) } as BoardWidget);
  };
  function submit(event: FormEvent) {
    event.preventDefault();
    let next = { ...draft, title: draft.title.trim() } as BoardWidget;
    if (isBoardSiteWidget(next) && !next.siteId) return setError(m.board_editor_site_required());
    if (next.kind === "note" && !next.text.trim()) return setError(m.board_editor_note_required());
    if (next.kind === "funnel" && !next.funnelId) return setError(m.board_editor_funnel_required());
    if (next.kind === "breakdown" && customProperty) {
      const trimmed = property.trim();
      if (!trimmed.length || trimmed.length > 200) return setError(m.board_editor_property_required());
      next = { ...next, dimension: `prop:${trimmed}` };
    }
    onSave(next);
  }
  const filters = isBoardSiteWidget(draft) ? draft.filters : [];
  const setFilters = (next: DashboardFilter[]) => { if (isBoardSiteWidget(draft)) change({ ...draft, filters: next }); };
  const filterCount = expandedFilterCount(filters, segments);
  return <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
    <DialogContent className="flex max-h-[90dvh] flex-col gap-0 overflow-hidden p-0 sm:max-w-[560px]">
      <DialogHeader className="shrink-0 border-b border-border px-4 py-4 pr-14 sm:px-6">
        <DialogTitle>{initial ? m.board_editor_edit_title() : m.board_editor_add_title()}</DialogTitle>
        <DialogDescription>{m.board_editor_description()}</DialogDescription>
      </DialogHeader>
      <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-4 py-5 sm:px-6">
        {/* The filter controls stay outside the form: their buttons and nested dialogs must not submit it. */}
        <form id="board-widget-form" onSubmit={submit} className="space-y-5">
          <div className="grid gap-5 sm:grid-cols-2">
            <div className="space-y-2">
              <Label htmlFor="board-widget-kind">{m.board_editor_kind()}</Label>
              {initial
                ? <p id="board-widget-kind" className="flex min-h-10 items-center text-sm">{widgetKindLabel(draft.kind)}</p>
                : <Select value={draft.kind} onValueChange={(value) => setKind(value as BoardWidgetKind)}>
                    <SelectTrigger id="board-widget-kind"><SelectValue /></SelectTrigger>
                    <SelectContent>{boardWidgetKinds.map((kind) => <SelectItem key={kind} value={kind}>{widgetKindLabel(kind)}</SelectItem>)}</SelectContent>
                  </Select>}
            </div>
            {isBoardSiteWidget(draft) && <div className="space-y-2">
              <Label htmlFor="board-widget-site">{m.site_a59fe6()}</Label>
              <Select value={site ? draft.siteId : undefined} onValueChange={setSite}>
                <SelectTrigger id="board-widget-site"><SelectValue placeholder={draft.siteId ? m.board_editor_site_unavailable() : m.board_editor_site_placeholder()} /></SelectTrigger>
                <SelectContent>{sites.map((s) => <SelectItem key={s.id} value={s.id}>{s.name || s.domain}</SelectItem>)}</SelectContent>
              </Select>
            </div>}
          </div>

          {draft.kind === "metric" && <div className="space-y-2">
            <Label htmlFor="board-widget-metric">{m.board_editor_metric()}</Label>
            <Select value={draft.metric} onValueChange={(value) => change({ ...draft, metric: value as BoardMetric })}>
              <SelectTrigger id="board-widget-metric" className="sm:max-w-64"><SelectValue /></SelectTrigger>
              <SelectContent>{boardMetrics.map((metric) => <SelectItem key={metric} value={metric}>{metricLabel(metric)}</SelectItem>)}</SelectContent>
            </Select>
          </div>}

          {draft.kind === "timeseries" && <div className="grid gap-5 sm:grid-cols-2">
            <div className="space-y-2">
              <Label htmlFor="board-widget-metric">{m.board_editor_metric()}</Label>
              <Select value={draft.metrics[0]} onValueChange={(value) => change({ ...draft, metrics: [value as BoardMetric, ...draft.metrics.slice(1).filter((metric) => metric !== value)] })}>
                <SelectTrigger id="board-widget-metric"><SelectValue /></SelectTrigger>
                <SelectContent>{boardMetrics.map((metric) => <SelectItem key={metric} value={metric}>{metricLabel(metric)}</SelectItem>)}</SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <Label htmlFor="board-widget-metric-2">{m.board_editor_second_metric()}</Label>
              <Select value={draft.metrics[1] ?? NONE} onValueChange={(value) => change({ ...draft, metrics: value === NONE ? [draft.metrics[0]!] : [draft.metrics[0]!, value as BoardMetric] })}>
                <SelectTrigger id="board-widget-metric-2"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value={NONE}>{m.board_editor_no_second_metric()}</SelectItem>
                  {boardMetrics.filter((metric) => metric !== draft.metrics[0]).map((metric) => <SelectItem key={metric} value={metric}>{metricLabel(metric)}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
          </div>}

          {draft.kind === "breakdown" && <>
            <div className="grid gap-5 sm:grid-cols-2">
              <div className="space-y-2">
                <Label htmlFor="board-widget-dimension">{m.board_editor_dimension()}</Label>
                <Select value={customProperty ? CUSTOM_PROPERTY : draft.dimension} onValueChange={(value) => {
                  setCustomProperty(value === CUSTOM_PROPERTY);
                  if (value !== CUSTOM_PROPERTY) change({ ...draft, dimension: value as ReportDimension });
                  else setError("");
                }}>
                  <SelectTrigger id="board-widget-dimension"><SelectValue /></SelectTrigger>
                  <SelectContent className="max-h-72">
                    {dimensions.map((dimension) => <SelectItem key={dimension} value={dimension}>{dimensionLabel(dimension)}</SelectItem>)}
                    <SelectItem value={CUSTOM_PROPERTY}>{m.board_editor_custom_property()}</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-2">
                <Label htmlFor="board-widget-rows">{m.board_editor_rows()}</Label>
                <Select value={String(draft.limit)} onValueChange={(value) => change({ ...draft, limit: Number(value) })}>
                  <SelectTrigger id="board-widget-rows"><SelectValue /></SelectTrigger>
                  <SelectContent>{[...new Set([...rowChoices, draft.limit])].sort((a, b) => a - b).map((rows) => <SelectItem key={rows} value={String(rows)}>{rows}</SelectItem>)}</SelectContent>
                </Select>
              </div>
            </div>
            {customProperty && <div className="space-y-2">
              <Label htmlFor="board-widget-property">{m.board_editor_property()}</Label>
              <Input id="board-widget-property" value={property} maxLength={200} autoComplete="off" autoCapitalize="none" spellCheck={false}
                onChange={(event) => { setProperty(event.target.value); setError(""); }} aria-describedby="board-widget-property-help" />
              <p id="board-widget-property-help" className="text-xs leading-5 text-muted-foreground">{m.board_editor_property_help()}</p>
            </div>}
          </>}

          {draft.kind === "funnel" && <div className="space-y-2">
            <Label htmlFor="board-widget-funnel">{m.board_kind_funnel()}</Label>
            <Select value={funnels.data?.some((funnel) => funnel.id === draft.funnelId) ? draft.funnelId : undefined} onValueChange={(funnelId) => change({ ...draft, funnelId })} disabled={!site || !funnels.data?.length}>
              <SelectTrigger id="board-widget-funnel"><SelectValue placeholder={!site ? m.board_editor_site_placeholder() : funnels.isPending ? m.loading_21bd73() : funnels.error ? m.could_not_load_d1d044() : funnels.data?.length ? m.board_editor_funnel_placeholder() : m.board_editor_no_funnels()} /></SelectTrigger>
              <SelectContent>{funnels.data?.map((funnel) => <SelectItem key={funnel.id} value={funnel.id}>{funnel.name}</SelectItem>)}</SelectContent>
            </Select>
          </div>}

          {draft.kind === "note" && <div className="space-y-2">
            <Label htmlFor="board-widget-text">{m.board_editor_note()}</Label>
            <Textarea id="board-widget-text" rows={6} maxLength={boardLimits.noteLength} value={draft.text} aria-describedby="board-widget-text-help"
              onChange={(event) => change({ ...draft, text: event.target.value })} />
            <p id="board-widget-text-help" className="text-xs leading-5 text-muted-foreground">{m.board_editor_note_help()}</p>
          </div>}

          <div className="space-y-2">
            <Label htmlFor="board-widget-title">{m.board_editor_title()}</Label>
            <Input id="board-widget-title" value={draft.title} maxLength={boardLimits.titleLength} placeholder={widgetTitle({ ...draft, title: "" }) || undefined}
              onChange={(event) => change({ ...draft, title: event.target.value })} />
          </div>
        </form>

          {isBoardSiteWidget(draft) && site && <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-sm font-medium">{m.board_editor_filters()}</span>
              <FilterButton site={site} selection={selection} filters={filters} onChange={setFilters} filterCount={filterCount}
                limitMessage={filterCount >= maxReportFilters ? m.segments_filter_limit_reached() : undefined}
                menuExtra={() => <SegmentItems site={site} visibility={visibility} filters={filters} onChange={setFilters} />} />
            </div>
            {filters.length
              ? <div className="-mb-4"><FilterChips site={site} selection={selection} filters={filters} onChange={setFilters}
                  segmentChip={(filter, remove) => <SegmentChip site={site} visibility={visibility} filter={filter} onRemove={remove} />} /></div>
              : <p className="text-xs leading-5 text-muted-foreground">{draft.kind === "realtime" ? m.board_editor_filters_realtime() : m.board_editor_filters_empty()}</p>}
          </div>}
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      </div>
      <DialogFooter className="shrink-0 border-t border-border px-4 py-3 sm:px-6 sm:py-4">
        <DialogClose asChild><Button type="button" variant="outline">{m.cancel_2cd0f3()}</Button></DialogClose>
        <Button type="submit" form="board-widget-form">{initial ? m.board_editor_apply() : m.board_editor_add()}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
