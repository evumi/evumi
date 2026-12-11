import * as m from "@evumi/i18n/messages";
import { getLocale } from "@evumi/i18n";
import { Link, useNavigate } from "@tanstack/react-router";
import { useMemo, useRef, useState } from "react";
import { ArrowLeft, Copy, Lock, MoreHorizontal, Pencil, Plus, Trash2, Users } from "lucide-react";
import { Button } from "@evumi/ui/components/button";
import { Card, CardContent } from "@evumi/ui/components/card";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@evumi/ui/components/dropdown-menu";
import { Skeleton } from "@evumi/ui/components/skeleton";
import { EmptyState, ErrorState } from "@evumi/ui";
import { DataTable, type ColumnDef } from "@evumi/data-table";
import type { BoardSummary } from "@evumi/shared";
import { AppFrame } from "../../components/app-frame";
import type { Me } from "../../lib/session";
import { teamSitesLocation } from "../../lib/team-sites";
import { canShareBoards, useBoards, type Team } from "./api";
import { BoardDialogs, visibilityLabel, type BoardDialogState } from "./board-dialogs";

export function VisibilityBadge({ visibility }: { visibility: BoardSummary["visibility"] }) {
  const Icon = visibility === "team" ? Users : Lock;
  return <span className="inline-flex shrink-0 items-center gap-1 rounded-sm bg-muted px-1.5 py-0.5 text-[11px] leading-4 text-muted-foreground">
    <Icon aria-hidden="true" className="size-3" />{visibilityLabel(visibility)}
  </span>;
}

/** `/:teamSlug/boards`: the team's shared boards and the reader's personal ones. */
export function BoardsPage({ me, team }: { me: Me; team: Team }) {
  const navigate = useNavigate(), locale = getLocale();
  const boards = useBoards(team.id);
  const [dialog, setDialog] = useState<BoardDialogState | null>(null);
  const create = useRef<HTMLButtonElement>(null);
  const shareable = canShareBoards(team.role);
  const open = (board: { id: string }) => void navigate({ to: "/$teamSlug/boards/$boardId", params: { teamSlug: team.slug, boardId: board.id }, search: {} });
  const columns = useMemo<ColumnDef<BoardSummary>[]>(() => [
    {
      id: "name", header: m.board_name_label(), meta: { align: "left" },
      cell: ({ row }) => <div className="flex min-w-0 items-center gap-2">
        <Link to="/$teamSlug/boards/$boardId" params={{ teamSlug: team.slug, boardId: row.original.id }} search={{}}
          className="min-w-0 truncate font-medium hover:text-primary" title={row.original.name}>{row.original.name}</Link>
        <VisibilityBadge visibility={row.original.visibility} />
      </div>,
    },
    { id: "widgets", header: m.board_widgets_column(), size: 96, meta: { align: "right" }, cell: ({ row }) => <span className="tabular-nums">{row.original.widgetCount}</span> },
    {
      id: "updated", header: m.board_updated_column(), size: 176, meta: { align: "left" },
      cell: ({ row }) => <span className="whitespace-nowrap text-muted-foreground" title={row.original.createdByName ? m.board_created_by({ name: row.original.createdByName }) : undefined}>
        {new Date(row.original.updatedAt).toLocaleDateString(locale, { year: "numeric", month: "short", day: "numeric" })}
      </span>,
    },
    {
      id: "actions", header: m.actions_label(), size: 72, meta: { align: "right" },
      cell: ({ row }) => {
        const board = row.original;
        return <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon-32" aria-label={m.board_actions_for({ name: board.name })}><MoreHorizontal className="size-4" /></Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="evumi-nav-menu">
            {board.canEdit && <DropdownMenuItem className="evumi-menu-row" onSelect={() => setDialog({ kind: "rename", board })}><Pencil className="size-4" /><span>{m.board_rename_action()}</span></DropdownMenuItem>}
            <DropdownMenuItem className="evumi-menu-row" onSelect={() => setDialog({ kind: "duplicate", board })}><Copy className="size-4" /><span>{m.board_duplicate_action()}</span></DropdownMenuItem>
            {board.canEdit && shareable && <DropdownMenuItem className="evumi-menu-row" onSelect={() => setDialog({ kind: "visibility", board, next: board.visibility === "team" ? "personal" : "team" })}>
              {board.visibility === "team" ? <Lock className="size-4" /> : <Users className="size-4" />}
              <span>{board.visibility === "team" ? m.board_make_personal_action() : m.board_share_action()}</span>
            </DropdownMenuItem>}
            {board.canEdit && <>
              <DropdownMenuSeparator />
              <DropdownMenuItem className="evumi-menu-row text-destructive focus:text-destructive" onSelect={() => setDialog({ kind: "delete", board })}><Trash2 className="size-4" /><span>{m.board_delete_action()}</span></DropdownMenuItem>
            </>}
          </DropdownMenuContent>
        </DropdownMenu>;
      },
    },
  ], [team.slug, shareable, locale]);
  const newBoard = <Button ref={create} className="min-h-11 sm:min-h-9" iconLeft={<Plus />} onClick={() => setDialog({ kind: "create" })}>{m.board_new()}</Button>;
  return <AppFrame me={me} teamId={team.id} onTeamChange={(id) => {
    const next = me.teams.find((t) => t.id === id);
    if (next) void navigate({ to: "/$teamSlug/boards", params: { teamSlug: next.slug }, search: {} });
  }}>
    <div className="grid min-w-0 grid-cols-1 gap-6">
      <div className="flex min-w-0 flex-wrap items-end justify-between gap-3 border-b border-border pb-5">
        <div className="min-w-0 space-y-1">
          <Link {...teamSitesLocation(team)} className="inline-flex min-h-8 items-center gap-1.5 text-xs font-medium text-muted-foreground hover:text-foreground">
            <ArrowLeft className="size-3.5" />{m.team_sites_label()}
          </Link>
          <h1 className="truncate text-2xl font-semibold tracking-tight">{team.name} · {m.board_list_title()}</h1>
        </div>
        {!!boards.data?.length && newBoard}
      </div>
      {boards.isPending ? <Skeleton className="h-48 w-full" />
        : boards.error ? <ErrorState error={boards.error} retry={() => void boards.refetch()} />
        : !boards.data.length ? <EmptyState title={m.board_list_empty_title()} action={newBoard}>{m.board_list_empty_help()}</EmptyState>
        : <Card className="gap-0 py-0"><CardContent className="p-4 sm:p-5">
            <DataTable data={boards.data} columns={columns} label={m.board_list_title()} enableSorting={false} minWidth={520} />
          </CardContent></Card>}
    </div>
    <BoardDialogs team={team} state={dialog} onClose={() => setDialog(null)} onDone={(result) => {
      setDialog(null);
      if (result.kind === "create" || result.kind === "duplicate") open(result.board);
      // The row that opened the dialog is gone: hand the keyboard the page's main action.
      else if (result.kind === "delete") requestAnimationFrame(() => create.current?.focus());
    }} />
  </AppFrame>;
}
