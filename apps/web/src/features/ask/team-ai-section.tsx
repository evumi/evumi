import * as m from "@evumi/i18n/messages";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ErrorState } from "@evumi/ui";
import { Checkbox } from "@evumi/ui/components/checkbox";
import { Label } from "@evumi/ui/components/label";
import { Skeleton } from "@evumi/ui/components/skeleton";
import { toast } from "@evumi/ui/components/sonner";
import { api } from "../../lib/api";
import type { Me } from "../../lib/session";
import { Feedback, SettingsSection, message } from "../account/settings-shared";
import type { TeamAi } from "./ask-api";

/** Team settings → General: an owner or administrator lets members use the AI assistant. */
export function TeamAiSection({ team }: { team: Me["teams"][number] }) {
  const client = useQueryClient(), key = ["team-ai", team.id];
  const query = useQuery({ queryKey: key, queryFn: () => api<TeamAi>(`/api/teams/${team.id}/ai`), retry: false });
  const [pending, setPending] = useState(false), [error, setError] = useState("");
  const state = query.data;
  async function save(enabled: boolean) {
    if (pending) return;
    setPending(true); setError("");
    try {
      const saved = await api<TeamAi>(`/api/teams/${team.id}/ai`, { enabled }, "PUT");
      client.setQueryData(key, saved);
      await client.invalidateQueries({ queryKey: ["ask-status"] });
      toast.success(enabled ? m.ask_team_on_toast() : m.ask_team_off_toast());
    } catch (e) { setError(message(e)); toast.error(message(e)); }
    finally { setPending(false); }
  }
  return <SettingsSection id="ai-assistant" title={m.ask_team_title()} description={m.ask_team_description()}>
    {query.isPending ? <Skeleton className="h-16 w-full max-w-lg" /> : query.error ? <ErrorState error={query.error} retry={() => void query.refetch()} /> : state && <div className="max-w-lg space-y-3">
      <Label className="flex min-h-9 cursor-pointer items-start gap-3 text-sm font-medium leading-6">
        <Checkbox className="mt-1" checked={state.enabled} disabled={pending || !state.canManage || !state.configured} onCheckedChange={value => void save(value === true)} aria-describedby="team-ai-effect" />
        <span>{m.ask_team_toggle()}</span>
      </Label>
      <p id="team-ai-effect" className="text-sm leading-6 text-muted-foreground">
        {state.configured ? m.ask_team_provider({ provider: state.provider ?? "", model: state.model ?? "" }) : m.ask_team_not_configured()}
      </p>
      <Feedback error={error} />
    </div>}
  </SettingsSection>;
}
