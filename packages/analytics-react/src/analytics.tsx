import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { ConnectView, connectNotice, takeConnectResult } from "./connect-ui";
import { ReportCards } from "./report/cards";
import { evumiSiteUrl } from "./report/open-in-evumi";
import { clientId } from "./report/query";
import { useEvumi } from "./provider";
import { useReportState, type ReportState } from "./state";
import type { HostClient, HostState } from "./types";
import { ErrorState, Skeleton } from "./ui";

export type ReportControls = {
  state?: ReportState;
  onStateChange?: (next: ReportState) => void;
  initialState?: ReportState;
};

export function EvumiAnalytics(controls: ReportControls) {
  const { client } = useEvumi();
  if (client.kind === "session") {
    return <ReportView siteKey="session" controls={controls} />;
  }
  return <HostAnalytics client={client} controls={controls} />;
}

function ReportView({
  siteKey,
  controls,
  evumiSiteUrl,
}: {
  siteKey: string;
  controls: ReportControls;
  evumiSiteUrl?: string;
}) {
  const [state, setState] = useReportState(controls.state, controls.onStateChange, controls.initialState);
  return <ReportCards siteKey={siteKey} state={state} onStateChange={setState} evumiSiteUrl={evumiSiteUrl} />;
}

function HostAnalytics({ client, controls }: { client: HostClient; controls: ReportControls }) {
  const { messages } = useEvumi();
  const queryClient = useQueryClient();
  const key = ["evumi", clientId(client), "host-state"];
  const [connectResult] = useState(() =>
    typeof window !== "undefined" ? takeConnectResult(window.location.href).result : null,
  );

  useEffect(() => {
    const next = takeConnectResult(window.location.href);
    if (next.result !== null) window.history.replaceState(window.history.state, "", next.href);
  }, []);

  const stateQuery = useQuery<HostState>({
    queryKey: key,
    queryFn: ({ signal }) => client.state({ signal }),
  });
  const state = stateQuery.data;
  if (!state) {
    if (stateQuery.isPending) return <Skeleton className="ev:h-40" />;
    return <ErrorState error={stateQuery.error} onRetry={() => void stateQuery.refetch()} />;
  }

  if (state.status !== "ready" || !state.binding) {
    return (
      <ConnectView
        client={client}
        state={state}
        notice={connectNotice(connectResult, messages)}
        onState={(next) => queryClient.setQueryData(key, next)}
        onRetry={() => void stateQuery.refetch()}
      />
    );
  }

  // Disconnecting is a host setting (Berth puts it in the service settings), not a report control.
  return <ReportView siteKey={state.binding.site.id} controls={controls} evumiSiteUrl={evumiSiteUrl(state)} />;
}
