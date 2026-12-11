import * as m from "@evumi/i18n/messages";
import { Link, useNavigate } from "@tanstack/react-router";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState, type DragEvent, type ReactNode } from "react";
import {
  ArrowLeft, ArrowLeftToLine, ArrowRightToLine, CalendarCheck, Copy, GripVertical, LoaderCircle, Lock, MoreHorizontal, Pencil, Plus,
  RefreshCw, Scaling, Settings2, Trash2, Users,
} from "lucide-react";
import { Button } from "@evumi/ui/components/button";
import { Card } from "@evumi/ui/components/card";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@evumi/ui/components/dialog";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@evumi/ui/components/dropdown-menu";
import { Skeleton } from "@evumi/ui/components/skeleton";
import { toast } from "@evumi/ui/components/sonner";
import { EmptyState, ErrorState } from "@evumi/ui";
import {
  boardHeights, boardLimits, boardWidths, isBoardSiteWidget,
  type Board, type BoardDefinition, type BoardHeight, type BoardSiteState, type BoardWidget, type BoardWidth, type Site,
} from "@evumi/shared";
import { AppFrame } from "../../components/app-frame";
import { ApiError } from "../../lib/api";
import { onReportResume } from "../../lib/report-query";
import type { DateSelection } from "../../lib/report-range";
import type { Me } from "../../lib/session";
import { message } from "../account/settings-shared";
import { DatePicker } from "../reports/date-picker";
import { boardKey, canShareBoards, rememberBoard, updateBoard, useBoard, type Team } from "./api";
import { BoardDialogs, type BoardDialogState } from "./board-dialogs";
import { boardSearchFor, boardSelection, sameRange, savableRange, type BoardSearch } from "./board-search";
import { VisibilityBadge } from "./boards-page";
import { dropWidget, heightClass, moveWidget, newWidgetId, sameDefinition, widthClass } from "./layout";
import { createRequestLimiter } from "./request-limit";
import { WidgetEditor } from "./widget-editor";
import { useSeen, WidgetContent, widgetTitle, type BoardRuntime } from "./widgets";

/** Reports a board sends at once; the rest wait their turn. */
const CONCURRENT_REPORTS = 4;
/** Returning to the tab refreshes the board at most this often. */
const RESUME_REFRESH_MS = 30_000;

const widthLabel = (w: BoardWidth) => ({ 3: m.board_width_quarter, 4: m.board_width_third, 6: m.board_width_half, 8: m.board_width_two_thirds, 12: m.board_width_full })[w]();
const heightLabel = (h: BoardHeight) => ({ s: m.board_height_short, m: m.board_height_medium, l: m.board_height_tall })[h]();

/** `/:teamSlug/boards/:boardId`: a board in view mode, and its editor for those who may change it. */
export function BoardPage({ me, team, boardId, search }: { me: Me; team: Team; boardId: string; search: BoardSearch }) {
  const navigate = useNavigate(), client = useQueryClient();
  const query = useBoard(boardId);
  const back = { to: "/$teamSlug/boards" as const, params: { teamSlug: team.slug }, search: {} };
  const frame = (children: ReactNode) => <AppFrame me={me} teamId={team.id} onTeamChange={(id) => {
    const next = me.teams.find((t) => t.id === id);
    if (next) void navigate({ to: "/$teamSlug/boards", params: { teamSlug: next.slug }, search: {} });
  }}>{children}</AppFrame>;
  const backLink = <Link {...back} className="inline-flex min-h-8 items-center gap-1.5 text-xs font-medium text-muted-foreground hover:text-foreground">
    <ArrowLeft className="size-3.5" />{m.board_list_title()}
  </Link>;
  if (query.isPending) return frame(<><Skeleton className="h-8 w-48" /><Skeleton className="mt-8 h-64 w-full" /></>);
  // A board of another team is as absent as one that does not exist.
  const missing = query.error instanceof ApiError && query.error.status === 404 || (query.data && query.data.teamId !== team.id);
  if (missing) return frame(<>{backLink}<EmptyState title={m.board_not_found_title()} action={<Button asChild variant="outline"><Link {...back}>{m.board_list_title()}</Link></Button>}>{m.board_not_found_help()}</EmptyState></>);
  if (query.error) return frame(<>{backLink}<ErrorState error={query.error} retry={() => void query.refetch()} /></>);
  return frame(<BoardView key={query.data.id} me={me} team={team} board={query.data} search={search} backLink={backLink}
    onReload={async () => { await client.invalidateQueries({ queryKey: boardKey(boardId) }); }} />);
}

function BoardView({ me, team, board, search, backLink, onReload }: {
  me: Me; team: Team; board: Board; search: BoardSearch; backLink: ReactNode; onReload: () => Promise<void>;
}) {
  const navigate = useNavigate(), client = useQueryClient();
  const [draft, setDraft] = useState<BoardDefinition | null>(null);
  const [editor, setEditor] = useState<{ widget?: BoardWidget; id: string } | null>(null);
  const [dialog, setDialog] = useState<BoardDialogState | null>(null);
  const [discarding, setDiscarding] = useState(false);
  const [saving, setSaving] = useState(false), [saveError, setSaveError] = useState<{ text: string; conflict: boolean } | null>(null);
  const [now, setNow] = useState(Date.now);
  const [drag, setDrag] = useState<string | null>(null), [armed, setArmed] = useState<string | null>(null);
  const [over, setOver] = useState<{ id: string; after: boolean } | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const refocus = useRef<{ id: string; control: "earlier" | "later" } | null>(null);
  const grid = useRef<HTMLDivElement>(null), addButton = useRef<HTMLButtonElement>(null);
  // The version this edit started from. The page may refetch the board meanwhile; saving against
  // the newer version would overwrite somebody else's change without the conflict being noticed.
  const baseVersion = useRef(board.version);
  const limit = useMemo(() => createRequestLimiter(CONCURRENT_REPORTS), []);

  const editing = draft !== null, definition = draft ?? board.definition, widgets = definition.widgets;
  const dirty = editing && !sameDefinition(draft, board.definition);
  const selection = boardSelection(search, board.definition.range);
  const runtime = useMemo<BoardRuntime>(() => ({ selection, now, limit }), [JSON.stringify(selection), now, limit]);
  const sites = useMemo(() => new Map(board.sites.map((site) => [site.id, site])), [board.sites]);
  // Sites of this team the writer may open: what a new widget can point at.
  const teamSites = useMemo(() => me.sites.filter((site) => site.teamId === team.id), [me.sites, team.id]);
  const timezone = board.sites[0]?.timezone ?? teamSites[0]?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const full = widgets.length >= boardLimits.widgets;
  const defaultRange = savableRange(selection);

  useEffect(() => onReportResume(() => setNow((at) => Date.now() - at > RESUME_REFRESH_MS ? Date.now() : at)), []);
  // Unsaved arrangement: the browser asks before the tab closes or reloads.
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);
  // A keyboard move re-orders the DOM; keep the focus on the control that was used.
  useEffect(() => {
    const target = refocus.current;
    if (!target) return;
    refocus.current = null;
    const card = grid.current?.querySelector<HTMLElement>(`[data-widget="${CSS.escape(target.id)}"]`);
    const control = card?.querySelector<HTMLButtonElement>(`[data-move="${target.control}"]:not(:disabled)`) ?? card?.querySelector<HTMLButtonElement>("[data-move]:not(:disabled)");
    control?.focus();
  }, [widgets]);

  const setSelection = (next: DateSelection) => {
    setNow(Date.now());
    void navigate({ to: "/$teamSlug/boards/$boardId", params: { teamSlug: team.slug, boardId: board.id }, search: boardSearchFor(next, board.definition.range), resetScroll: false });
  };
  const change = (next: BoardWidget[]) => { setDraft({ ...definition, widgets: next }); setSaveError(null); };
  const startEditing = (add = false) => {
    baseVersion.current = board.version;
    setDraft(structuredClone(board.definition));
    setSaveError(null);
    if (add) setEditor({ id: newWidgetId(board.definition.widgets) });
  };
  const stopEditing = () => { setDraft(null); setEditor(null); setSaveError(null); setDiscarding(false); setDrag(null); setOver(null); };
  async function save() {
    if (!draft || saving) return;
    setSaving(true); setSaveError(null);
    try {
      const saved = await updateBoard(board.id, { version: baseVersion.current, definition: draft });
      rememberBoard(client, saved);
      setDraft(null);
      toast.success(m.board_saved_toast());
    } catch (e) {
      const conflict = e instanceof ApiError && e.status === 409;
      setSaveError({ text: message(e), conflict });
      toast.error(message(e));
    } finally { setSaving(false); }
  }
  async function saveDefaultRange() {
    if (!defaultRange) return;
    try {
      rememberBoard(client, await updateBoard(board.id, { version: board.version, definition: { ...board.definition, range: defaultRange } }));
      // The saved range is now the default, so the address no longer needs to carry it.
      void navigate({ to: "/$teamSlug/boards/$boardId", params: { teamSlug: team.slug, boardId: board.id }, search: {}, replace: true, resetScroll: false });
      toast.success(m.board_default_range_saved_toast());
    } catch (e) { toast.error(message(e)); }
  }
  const move = (index: number, direction: 1 | -1) => {
    const widget = widgets[index]!, to = index + direction;
    if (to < 0 || to >= widgets.length) return;
    refocus.current = { id: widget.id, control: direction < 0 ? "earlier" : "later" };
    change(moveWidget(widgets, index, to));
    setAnnouncement(m.board_moved_announcement({ title: widgetTitle(widget) || m.board_kind_note(), position: String(to + 1), total: String(widgets.length) }));
  };
  const resize = (id: string, size: { w?: BoardWidth; h?: BoardHeight }) => change(widgets.map((widget) => widget.id === id ? { ...widget, ...size } : widget));
  const drop = (targetId: string, after: boolean) => {
    if (drag) change(dropWidget(widgets, drag, targetId, after));
    setDrag(null); setOver(null); setArmed(null);
  };

  return <div className="grid min-w-0 grid-cols-1 gap-6">
    <div className="flex min-w-0 flex-wrap items-end justify-between gap-3 border-b border-border pb-5">
      <div className="min-w-0 space-y-1">
        {backLink}
        <div className="flex min-w-0 items-center gap-2">
          <h1 className="truncate text-2xl font-semibold tracking-tight" title={board.name}>{board.name}</h1>
          <VisibilityBadge visibility={board.visibility} />
        </div>
      </div>
      {editing
        ? <div className="flex shrink-0 flex-wrap items-center gap-2">
            <Button ref={addButton} variant="outline" size="36" iconLeft={<Plus />} disabled={full || saving} title={full ? m.board_widget_limit({ limit: String(boardLimits.widgets) }) : undefined}
              onClick={() => setEditor({ id: newWidgetId(widgets) })}>{m.board_add_widget()}</Button>
            <Button variant="ghost" size="36" disabled={saving} onClick={() => dirty ? setDiscarding(true) : stopEditing()}>{m.cancel_2cd0f3()}</Button>
            <Button size="36" disabled={!dirty || saving} aria-busy={saving} iconLeft={saving ? <LoaderCircle className="animate-spin" /> : undefined} onClick={() => void save()}>{m.board_save()}</Button>
          </div>
        : <div className="flex min-w-0 flex-wrap items-center gap-1">
            <DatePicker value={selection} timezone={timezone} onChange={setSelection} />
            <Button variant="ghost" size="icon" className="size-9 text-muted-foreground hover:text-foreground" aria-label={m.refresh_analytics_bc87a4()} title={m.refresh_analytics_bc87a4()} onClick={() => setNow(Date.now())}>
              <RefreshCw className="size-4" aria-hidden="true" />
            </Button>
            {board.canEdit && <Button variant="outline" size="36" iconLeft={<Settings2 />} onClick={() => startEditing()}>{m.board_edit()}</Button>}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="icon" className="size-9" aria-label={m.board_actions_for({ name: board.name })}><MoreHorizontal className="size-4" /></Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="evumi-nav-menu">
                {board.canEdit && <DropdownMenuItem className="evumi-menu-row" onSelect={() => setDialog({ kind: "rename", board })}><Pencil className="size-4" /><span>{m.board_rename_action()}</span></DropdownMenuItem>}
                <DropdownMenuItem className="evumi-menu-row" onSelect={() => setDialog({ kind: "duplicate", board })}><Copy className="size-4" /><span>{m.board_duplicate_action()}</span></DropdownMenuItem>
                {board.canEdit && defaultRange && !sameRange(selection, board.definition.range) &&
                  <DropdownMenuItem className="evumi-menu-row" onSelect={() => void saveDefaultRange()}><CalendarCheck className="size-4" /><span>{m.board_save_default_range()}</span></DropdownMenuItem>}
                {board.canEdit && canShareBoards(team.role) && <DropdownMenuItem className="evumi-menu-row" onSelect={() => setDialog({ kind: "visibility", board, next: board.visibility === "team" ? "personal" : "team" })}>
                  {board.visibility === "team" ? <Lock className="size-4" /> : <Users className="size-4" />}
                  <span>{board.visibility === "team" ? m.board_make_personal_action() : m.board_share_action()}</span>
                </DropdownMenuItem>}
                {board.canEdit && <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem className="evumi-menu-row text-destructive focus:text-destructive" onSelect={() => setDialog({ kind: "delete", board })}><Trash2 className="size-4" /><span>{m.board_delete_action()}</span></DropdownMenuItem>
                </>}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>}
    </div>

    {editing && <p className="text-xs leading-5 text-muted-foreground">{m.board_edit_help()}</p>}
    {saveError && <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-destructive">
      <span>{saveError.text}</span>
      {saveError.conflict && <Button variant="outline" size="sm" onClick={() => { stopEditing(); void onReload(); }}>{m.board_reload()}</Button>}
    </div>}
    <p className="sr-only" role="status" aria-live="polite">{announcement}</p>

    {!widgets.length
      ? <EmptyState title={m.board_empty_title()} action={board.canEdit
          ? <Button iconLeft={<Plus />} onClick={() => editing ? setEditor({ id: newWidgetId(widgets) }) : startEditing(true)}>{m.board_add_first_widget()}</Button>
          : undefined}>
          {board.canEdit ? m.board_empty_help() : m.board_empty_readonly()}
        </EmptyState>
      : <div ref={grid} className="grid min-w-0 grid-cols-1 gap-6 md:grid-cols-12">
          {widgets.map((widget, index) => <WidgetCard key={widget.id} widget={widget} index={index} total={widgets.length} runtime={runtime}
            site={isBoardSiteWidget(widget) ? sites.get(widget.siteId) ?? (editing ? teamSites.find((site) => site.id === widget.siteId) : undefined) : undefined}
            unavailable={isBoardSiteWidget(widget) ? board.unavailableSites[widget.siteId] : undefined}
            editing={editing} draggable={armed === widget.id} dragging={drag === widget.id} dropHint={over?.id === widget.id && drag !== widget.id ? over.after ? "after" : "before" : undefined}
            onArm={(on) => setArmed(on ? widget.id : null)} onMove={(direction) => move(index, direction)} onResize={(size) => resize(widget.id, size)}
            onEdit={() => setEditor({ widget, id: widget.id })} onRemove={() => { change(widgets.filter((w) => w.id !== widget.id)); requestAnimationFrame(() => addButton.current?.focus()); }}
            onDragStart={(event) => { event.dataTransfer.effectAllowed = "move"; event.dataTransfer.setData("text/plain", widget.id); setDrag(widget.id); }}
            onDragOver={(event) => {
              if (!drag) return;
              event.preventDefault();
              event.dataTransfer.dropEffect = "move";
              // Past the card's diagonal counts as "after", for wide rows and narrow columns alike.
              const box = event.currentTarget.getBoundingClientRect();
              const after = (event.clientX - box.left) / box.width + (event.clientY - box.top) / box.height > 1;
              setOver((current) => current?.id === widget.id && current.after === after ? current : { id: widget.id, after });
            }}
            onDrop={(event) => { event.preventDefault(); drop(widget.id, over?.id === widget.id ? over.after : false); }}
            onDragEnd={() => { setDrag(null); setOver(null); setArmed(null); }} />)}
        </div>}

    {editor && <WidgetEditor key={editor.id} id={editor.id} initial={editor.widget} sites={teamSites} visibility={board.visibility} selection={selection}
      onClose={() => setEditor(null)}
      onSave={(widget) => {
        change(editor.widget ? widgets.map((w) => w.id === widget.id ? widget : w) : [...widgets, widget]);
        setEditor(null);
      }} />}
    <Dialog open={discarding} onOpenChange={setDiscarding}>
      <DialogContent className="sm:max-w-[420px]">
        <DialogHeader><DialogTitle>{m.board_discard_title()}</DialogTitle><DialogDescription>{m.board_discard_description()}</DialogDescription></DialogHeader>
        <DialogFooter>
          <DialogClose asChild><Button variant="outline">{m.board_keep_editing()}</Button></DialogClose>
          <Button variant="destructive" onClick={stopEditing}>{m.board_discard_action()}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
    <BoardDialogs team={team} state={dialog} onClose={() => setDialog(null)} onDone={(result) => {
      setDialog(null);
      if (result.kind === "delete") void navigate({ to: "/$teamSlug/boards", params: { teamSlug: team.slug }, search: {} });
      else if (result.kind === "duplicate") void navigate({ to: "/$teamSlug/boards/$boardId", params: { teamSlug: team.slug, boardId: result.board.id }, search: {} });
      // Made personal by someone who is not its new owner cannot happen: the writer becomes the owner.
    }} />
  </div>;
}

function WidgetCard({
  widget, index, total, site, unavailable, runtime, editing, draggable, dragging, dropHint,
  onArm, onMove, onResize, onEdit, onRemove, onDragStart, onDragOver, onDrop, onDragEnd,
}: {
  widget: BoardWidget; index: number; total: number; site?: Site; unavailable?: BoardSiteState; runtime: BoardRuntime;
  editing: boolean; draggable: boolean; dragging: boolean; dropHint?: "before" | "after";
  onArm: (armed: boolean) => void; onMove: (direction: 1 | -1) => void; onResize: (size: { w?: BoardWidth; h?: BoardHeight }) => void;
  onEdit: () => void; onRemove: () => void;
  onDragStart: (event: DragEvent<HTMLDivElement>) => void; onDragOver: (event: DragEvent<HTMLDivElement>) => void;
  onDrop: (event: DragEvent<HTMLDivElement>) => void; onDragEnd: () => void;
}) {
  const [ref, seen] = useSeen<HTMLDivElement>();
  const title = widgetTitle(widget), name = title || m.board_kind_note();
  // The site is named only when this reader may open it.
  const siteLabel = site ? site.name || site.domain : undefined;
  return <div ref={ref} data-widget={widget.id} className={`relative min-w-0 ${widthClass(widget.w)} ${dragging ? "opacity-50" : ""}`}
    draggable={editing && draggable} onDragStart={onDragStart} onDragOver={editing ? onDragOver : undefined} onDrop={editing ? onDrop : undefined} onDragEnd={onDragEnd}>
    {dropHint && <span aria-hidden="true" className={`pointer-events-none absolute inset-y-0 z-10 w-1 rounded-full bg-primary ${dropHint === "before" ? "-left-3" : "-right-3"}`} />}
    <Card className={`flex min-w-0 flex-col gap-0 overflow-hidden py-0 ${heightClass(widget.h)}`}>
      {(editing || title || siteLabel) && <div className="flex min-h-9 min-w-0 shrink-0 items-center gap-2 px-4 pt-3 sm:px-5">
        {editing && <span role="presentation" title={m.board_drag_to_reorder()} className="-ml-2 hidden cursor-grab touch-none rounded-sm p-1 text-muted-foreground hover:bg-muted-surface active:cursor-grabbing md:inline-flex"
          onPointerDown={() => onArm(true)} onPointerUp={() => onArm(false)}>
          <GripVertical aria-hidden="true" className="size-4" />
        </span>}
        <div className="min-w-0 flex-1">
          {title && <h2 className="truncate text-sm font-semibold" title={title}>{title}</h2>}
          {siteLabel && (editing
            ? <p className="truncate text-xs text-muted-foreground">{siteLabel}</p>
            : <Link to="/$domain" params={{ domain: site!.domain }} search={{}} className="block truncate text-xs text-muted-foreground hover:text-primary" title={m.board_open_site({ site: siteLabel })}>{siteLabel}</Link>)}
        </div>
        {editing && <div className="flex shrink-0 items-center">
          <Button variant="ghost" size="icon-32" data-move="earlier" disabled={index === 0} aria-label={m.board_move_earlier({ title: name })} title={m.board_move_earlier({ title: name })} onClick={() => onMove(-1)}><ArrowLeftToLine className="size-4" /></Button>
          <Button variant="ghost" size="icon-32" data-move="later" disabled={index === total - 1} aria-label={m.board_move_later({ title: name })} title={m.board_move_later({ title: name })} onClick={() => onMove(1)}><ArrowRightToLine className="size-4" /></Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="icon-32" aria-label={m.board_resize({ title: name })} title={m.board_resize({ title: name })}><Scaling className="size-4" /></Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-48">
              <DropdownMenuLabel className="px-2 pt-1.5 pb-1 text-xs font-normal normal-case tracking-normal text-muted-foreground">{m.board_width_label()}</DropdownMenuLabel>
              <DropdownMenuRadioGroup value={String(widget.w)} onValueChange={(value) => onResize({ w: Number(value) as BoardWidth })}>
                {boardWidths.map((w) => <DropdownMenuRadioItem key={w} value={String(w)}>{widthLabel(w)}</DropdownMenuRadioItem>)}
              </DropdownMenuRadioGroup>
              <DropdownMenuSeparator />
              <DropdownMenuLabel className="px-2 pt-1.5 pb-1 text-xs font-normal normal-case tracking-normal text-muted-foreground">{m.board_height_label()}</DropdownMenuLabel>
              <DropdownMenuRadioGroup value={widget.h} onValueChange={(value) => onResize({ h: value as BoardHeight })}>
                {boardHeights.map((h) => <DropdownMenuRadioItem key={h} value={h}>{heightLabel(h)}</DropdownMenuRadioItem>)}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
          <Button variant="ghost" size="icon-32" aria-label={m.board_edit_widget({ title: name })} title={m.board_edit_widget({ title: name })} onClick={onEdit}><Pencil className="size-4" /></Button>
          <Button variant="ghost" size="icon-32" aria-label={m.board_remove_widget({ title: name })} title={m.board_remove_widget({ title: name })} onClick={onRemove}><Trash2 className="size-4" /></Button>
        </div>}
      </div>}
      <div className={`min-h-0 min-w-0 flex-1 pb-4 md:overflow-auto ${widget.kind === "timeseries" ? "pt-1" : `px-4 sm:px-5 ${editing || title || siteLabel ? "pt-2" : "pt-4"}`}`}>
        <WidgetContent widget={widget} site={site} unavailable={unavailable} runtime={runtime} enabled={seen} />
      </div>
    </Card>
  </div>;
}
