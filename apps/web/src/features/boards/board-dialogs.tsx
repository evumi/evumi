import * as m from "@evumi/i18n/messages";
import { useState, type FormEvent } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { LoaderCircle } from "lucide-react";
import { Button } from "@evumi/ui/components/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@evumi/ui/components/dialog";
import { Input } from "@evumi/ui/components/input";
import { Label } from "@evumi/ui/components/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@evumi/ui/components/select";
import { toast } from "@evumi/ui/components/sonner";
import { boardLimits, type Board, type BoardSummary, type BoardVisibility } from "@evumi/shared";
import { message } from "../account/settings-shared";
import { boardKey, boardsKey, canShareBoards, createBoard, deleteBoard, duplicateBoard, rememberBoard, updateBoard, type Team } from "./api";

export type BoardDialogState =
  | { kind: "create" }
  | { kind: "rename"; board: BoardSummary }
  | { kind: "duplicate"; board: BoardSummary }
  | { kind: "visibility"; board: BoardSummary; next: BoardVisibility }
  | { kind: "delete"; board: BoardSummary };
export type BoardDialogResult =
  | { kind: "create" | "duplicate" | "rename" | "visibility"; board: Board }
  | { kind: "delete"; boardId: string };

export const visibilityLabel = (visibility: BoardVisibility) => visibility === "team" ? m.board_visibility_team() : m.board_visibility_personal();

/**
 * Every dialog that changes a board as a whole: create, rename, copy, share or take private,
 * delete. Success is reported only after the server confirmed it; a failure keeps the dialog
 * and what was typed.
 */
export function BoardDialogs({ team, state, onClose, onDone }: {
  team: Team; state: BoardDialogState | null; onClose: () => void; onDone: (result: BoardDialogResult) => void;
}) {
  if (!state) return null;
  const key = state.kind === "create" ? "create" : `${state.kind}:${state.board.id}`;
  return state.kind === "create" || state.kind === "rename" || state.kind === "duplicate"
    ? <NameDialog key={key} team={team} state={state} onClose={onClose} onDone={onDone} />
    : <ConfirmDialog key={key} state={state} onClose={onClose} onDone={onDone} />;
}

function NameDialog({ team, state, onClose, onDone }: {
  team: Team; state: Extract<BoardDialogState, { kind: "create" | "rename" | "duplicate" }>; onClose: () => void; onDone: (result: BoardDialogResult) => void;
}) {
  const client = useQueryClient(), shareable = canShareBoards(team.role);
  const [name, setName] = useState(state.kind === "create" ? "" : state.kind === "rename" ? state.board.name : m.board_copy_name({ name: state.board.name }).slice(0, boardLimits.nameLength));
  const [visibility, setVisibility] = useState<BoardVisibility>("personal");
  const [pending, setPending] = useState(false), [error, setError] = useState("");
  async function submit(event: FormEvent) {
    event.preventDefault();
    const trimmed = name.trim();
    if (pending || !trimmed) return;
    setPending(true); setError("");
    try {
      const board = state.kind === "create" ? await createBoard(team.id, { name: trimmed, visibility })
        : state.kind === "duplicate" ? await duplicateBoard(state.board.id, { name: trimmed, visibility })
        : await updateBoard(state.board.id, { version: state.board.version, name: trimmed });
      rememberBoard(client, board);
      toast.success(state.kind === "create" ? m.board_created_toast() : state.kind === "duplicate" ? m.board_duplicated_toast() : m.board_renamed_toast());
      onDone({ kind: state.kind, board });
    } catch (e) {
      setError(message(e));
      // Somebody else saved the board first: show the current one behind the dialog.
      if (state.kind === "rename") void client.invalidateQueries({ queryKey: boardsKey(team.id) });
    } finally { setPending(false); }
  }
  const title = state.kind === "create" ? m.board_create_title() : state.kind === "rename" ? m.board_rename_title() : m.board_duplicate_title();
  return <Dialog open onOpenChange={(open) => { if (!open && !pending) onClose(); }}>
    <DialogContent className="sm:max-w-[420px]">
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription>{state.kind === "create" ? m.board_create_description() : state.kind === "rename" ? m.board_rename_description() : m.board_duplicate_description()}</DialogDescription>
      </DialogHeader>
      <form onSubmit={submit} className="space-y-5">
        <div className="space-y-2">
          <Label htmlFor="board-name">{m.board_name_label()}</Label>
          <Input id="board-name" required autoFocus maxLength={boardLimits.nameLength} value={name} disabled={pending}
            onChange={(event) => { setName(event.target.value); setError(""); }} aria-invalid={!!error} aria-describedby={error ? "board-name-error" : undefined} />
        </div>
        {state.kind !== "rename" && <div className="space-y-2">
          <Label htmlFor="board-visibility">{m.board_visibility_label()}</Label>
          <Select value={visibility} onValueChange={(value) => setVisibility(value as BoardVisibility)} disabled={pending || !shareable}>
            <SelectTrigger id="board-visibility" aria-describedby="board-visibility-help"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="personal">{m.board_visibility_personal()}</SelectItem>
              {shareable && <SelectItem value="team">{m.board_visibility_team()}</SelectItem>}
            </SelectContent>
          </Select>
          <p id="board-visibility-help" className="text-xs leading-5 text-muted-foreground">
            {!shareable ? m.board_visibility_editors_only() : visibility === "team" ? m.board_visibility_team_help() : m.board_visibility_personal_help()}
          </p>
        </div>}
        {state.kind === "duplicate" && <p className="text-xs leading-5 text-muted-foreground">{m.board_duplicate_scope()}</p>}
        {error && <p id="board-name-error" role="alert" className="text-sm text-destructive">{error}</p>}
        <DialogFooter>
          <DialogClose asChild><Button type="button" variant="outline" disabled={pending}>{m.cancel_2cd0f3()}</Button></DialogClose>
          <Button type="submit" disabled={pending || !name.trim()} aria-busy={pending} iconLeft={pending ? <LoaderCircle className="animate-spin" /> : undefined}>
            {state.kind === "create" ? m.board_create_action() : state.kind === "rename" ? m.save_a3030b() : m.board_duplicate_action()}
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>;
}

function ConfirmDialog({ state, onClose, onDone }: {
  state: Extract<BoardDialogState, { kind: "visibility" | "delete" }>; onClose: () => void; onDone: (result: BoardDialogResult) => void;
}) {
  const client = useQueryClient(), { board } = state;
  const [pending, setPending] = useState(false), [error, setError] = useState("");
  async function confirm() {
    if (pending) return;
    setPending(true); setError("");
    try {
      if (state.kind === "delete") {
        await deleteBoard(board.id);
        client.removeQueries({ queryKey: boardKey(board.id) });
        await client.invalidateQueries({ queryKey: boardsKey(board.teamId) });
        toast.success(m.board_deleted_toast());
        onDone({ kind: "delete", boardId: board.id });
      } else {
        const saved = await updateBoard(board.id, { version: board.version, visibility: state.next });
        rememberBoard(client, saved);
        toast.success(state.next === "team" ? m.board_shared_toast() : m.board_made_personal_toast());
        onDone({ kind: "visibility", board: saved });
      }
    } catch (e) {
      setError(message(e));
      void client.invalidateQueries({ queryKey: boardsKey(board.teamId) });
    } finally { setPending(false); }
  }
  const sharing = state.kind === "visibility" && state.next === "team";
  return <Dialog open onOpenChange={(open) => { if (!open && !pending) onClose(); }}>
    <DialogContent className="sm:max-w-[420px]">
      <DialogHeader>
        <DialogTitle>{state.kind === "delete" ? m.board_delete_title() : sharing ? m.board_share_title() : m.board_make_personal_title()}</DialogTitle>
        <DialogDescription>
          {state.kind === "delete" ? m.board_delete_description({ name: board.name }) : sharing ? m.board_share_description({ name: board.name }) : m.board_make_personal_description({ name: board.name })}
        </DialogDescription>
      </DialogHeader>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <DialogFooter>
        <DialogClose asChild><Button type="button" variant="outline" disabled={pending}>{m.cancel_2cd0f3()}</Button></DialogClose>
        <Button type="button" variant={state.kind === "delete" ? "destructive" : "default"} disabled={pending} aria-busy={pending}
          iconLeft={pending ? <LoaderCircle className="animate-spin" /> : undefined} onClick={() => void confirm()}>
          {state.kind === "delete" ? m.board_delete_action() : sharing ? m.board_share_action() : m.board_make_personal_action()}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
