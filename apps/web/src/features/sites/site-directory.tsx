import { siteRouteKey } from "@evumi/shared";
import * as m from "@evumi/i18n/messages";
import {
	useNavigate,
	Link,
} from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Button } from "@evumi/ui/components/button";
import { Input } from "@evumi/ui/components/input";
import { Card, CardContent } from "@evumi/ui/components/card";
import {
	DropdownMenu,
	DropdownMenuTrigger,
	DropdownMenuContent,
	DropdownMenuItem,
} from "@evumi/ui/components/dropdown-menu";
import { Skeleton } from "@evumi/ui/components/skeleton";
import { EmptyState, ErrorState, Sparkline, formatNumber } from "@evumi/ui";
import {
	ArrowUpRight,
	ChevronLeft,
	ChevronRight,
	Globe,
	MoreHorizontal,
	Plus,
	Search,
	Settings2,
} from "lucide-react";
import type { Site, SiteSummary } from "@evumi/shared";
import { api } from "../../lib/api";
import { AppFrame } from "../../components/app-frame";
import type { Me } from "../../lib/session";
import { Checkbox } from "@evumi/ui/components/checkbox";
import { Label } from "@evumi/ui/components/label";
import { siteReportLocation } from "../../lib/site-routes";
import { directoryPreference, rememberDirectory, teamSitesLocation, exploreSitesLocation } from "../../lib/team-sites";

export function SiteDirectory({ me, teamId }: { me: Me | null; teamId?: string }) {
  const navigate = useNavigate();
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(0);
  const [lastTeamId, setLastTeamId] = useState<string>();
  useEffect(() => { if (me) setLastTeamId(directoryPreference(me.user.id).teamId); }, [me?.user.id]);
  const team = me?.teams.find(t => t.id === (teamId || lastTeamId)) || me?.teams[0];
  const scoped = !!teamId;
  const canAdd = !!team && ["owner", "admin"].includes(team.role);
  const listed = useQuery({ queryKey: ["public-sites"], queryFn: () => api<Site[]>("/api/public/sites"), enabled: !scoped, retry: false });
  const source = scoped ? (me?.sites.filter(s => s.teamId === teamId) || []) : (listed.data || []);
  const sites = source.filter(s => `${s.name || ""} ${s.domain}`.toLowerCase().includes(search.toLowerCase()));
  const currentPage = Math.min(page, Math.max(0, Math.ceil(sites.length / 12) - 1));
  const chooseTeam = (id: string) => {
    if (!me) return;
    const selected = me.teams.find(t => t.id === id);
    if (!selected) return;
    rememberDirectory(me.user.id, selected.id, false);
    void navigate(teamSitesLocation(selected));
    setSearch(""); setPage(0);
  };
  return <AppFrame me={me} teamId={team?.id} onTeamChange={chooseTeam}>
    <h1 className="border-b border-border pb-5 text-2xl font-semibold tracking-tight">{scoped ? team?.name : m.explore_sites_title()}</h1>
    <div className="flex flex-wrap items-center justify-between gap-4 pt-5">
      <div className="relative w-full sm:max-w-72">
        <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground"/>
        <Input aria-label={m.search_sites_86f38d()} placeholder={m.search_sites_66c866()} className="pl-9" value={search} onChange={e => {setSearch(e.target.value);setPage(0);}}/>
      </div>
      {me && <div className="flex w-full flex-wrap items-center justify-between gap-3 sm:w-auto sm:justify-end">
        <Label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm font-normal">
          <Checkbox checked={scoped} disabled={!team} onCheckedChange={checked => {
            if (!team) return;
            rememberDirectory(me.user.id, team.id, checked !== true);
            setLastTeamId(team.id); setSearch(""); setPage(0);
            void navigate(checked === true ? teamSitesLocation(team) : exploreSitesLocation());
          }}/>{m.only_current_team()}
        </Label>
        {canAdd && <Button asChild><Link to="/sites/new" search={{team:team!.id}}><Plus/>{m.add_website_618167()}</Link></Button>}
      </div>}
    </div>
    {!scoped && listed.isPending ? <Skeleton className="mt-6 h-48"/> : !scoped && listed.error ?
      <ErrorState error={listed.error} retry={() => void listed.refetch()}/> : sites.length ? <>
      <div className="mt-6 grid grid-cols-1 gap-6 sm:grid-cols-2 lg:grid-cols-3">{sites.slice(currentPage*12,(currentPage+1)*12).map(site => <SiteCard key={site.id} site={site}/>)}</div>
      {sites.length > 12 && <div className="mt-6 flex items-center justify-end gap-4">
        <span className="text-sm text-muted-foreground">{currentPage+1} / {Math.ceil(sites.length/12)}</span>
        <Button variant="outline" size="icon" disabled={currentPage===0} aria-label={m.previous_c9b9ae()} onClick={() => setPage(currentPage-1)}><ChevronLeft/></Button>
        <Button variant="outline" size="icon" disabled={(currentPage+1)*12>=sites.length} aria-label={m.next_8a8542()} onClick={() => setPage(currentPage+1)}><ChevronRight/></Button>
      </div>}
    </> : <EmptyState title={search ? m.no_sites_found_0cb646() : !scoped ? m.explore_sites_empty() : canAdd ? m.add_your_first_website_394442() : m.no_accessible_sites_yet_043c2a()}
      action={search ? <Button variant="outline" onClick={() => setSearch("")}>{m.clear_search_ee32f2()}</Button> : scoped && canAdd ? <Button asChild><Link to="/sites/new" search={{team:team!.id}}><Plus/>{m.add_website_618167()}</Link></Button> : undefined}>
      {search ? m.try_a_different_domain_keyword_e69a2d() : !scoped ? m.explore_sites_empty_help() : canAdd ? m.understand_your_visitors_with_simple_170c66() : m.ask_a_team_administrator_to_a781ed()}
    </EmptyState>}
  </AppFrame>;
}
function SiteCard({ site }: { site: Site }) {
	const query = useQuery({
		queryKey: ["site-summary", site.publicAccess ? "public" : "member", site.teamId, site.id],
		queryFn: () => api<SiteSummary>(`/api/sites/${site.id}/summary`),
		refetchInterval: 30000,
	});
	const change = query.data?.previousVisitors
		? Math.round((query.data.visitors / query.data.previousVisitors - 1) * 100)
		: null;
	return (
		<Card className="group relative gap-0 py-0">
			<Link
				{...siteReportLocation(site)}
				search={{}}
				className="block outline-offset-4"
			>
				<CardContent className="px-6 py-6">
					<div className="flex items-center gap-2.5 pr-7">
						<Globe className="size-5 shrink-0 text-muted-foreground" />
						<h2 className="truncate text-base font-medium group-hover:text-primary">{site.name || site.domain}</h2>
					</div>
					{site.name && site.name !== site.domain && <p className="mt-1 truncate text-xs text-muted-foreground">{site.domain}</p>}
					{query.isPending ? (
						<div className="mt-6 grid gap-4">
							<Skeleton className="h-16 w-full" />
							<Skeleton className="h-5 w-40" />
						</div>
					) : query.error ? (
						<ErrorState error={query.error} />
					) : (
						<>
							<div className="mt-5 -mx-4">
								<Sparkline data={query.data!.hours} />
							</div>
							<div className="mt-2 flex items-baseline justify-between gap-2">
								<p className="text-xs text-muted-foreground">
									<strong className="mr-1 text-lg font-semibold tabular-nums text-foreground">
										{formatNumber(query.data!.visitors)}
									</strong>
									{m.visitors_last_24_hours_7c36f4()}</p>
								{change !== null && (
									<span
										className={`text-xs tabular-nums ${change >= 0 ? "text-success" : "text-destructive"}`}
									>
										{change > 0 ? "+" : ""}
										{change}%
									</span>
								)}
							</div>
						</>
					)}
				</CardContent>
			</Link>
			<DropdownMenu>
				<DropdownMenuTrigger asChild>
					<Button
						variant="ghost"
						size="icon"
						className="absolute top-4 right-3 size-8"
						aria-label={m.value_actions_b88768({p0: site.domain})}
					>
						<MoreHorizontal />
					</Button>
				</DropdownMenuTrigger>
				<DropdownMenuContent align="end">
					<DropdownMenuItem asChild>
						<Link
							{...siteReportLocation(site)}
							search={{}}
						>
							<ArrowUpRight />
							{m.view_analytics_362098()}</Link>
					</DropdownMenuItem>
					{site.canEdit && <DropdownMenuItem asChild>
						<Link
							to="/$domain/settings/$section"
							params={{ domain: siteRouteKey(site), section: "general" }}
							search={{}}
						>
							<Settings2 />
							{m.site_settings_f0cac3()}</Link>
					</DropdownMenuItem>}
				</DropdownMenuContent>
			</DropdownMenu>
		</Card>
	);
}
