import { teamSitesLocation } from "../lib/team-sites";
import { AccountMenu } from "./account-menu";
import { LanguageSwitcher } from "./language-menu";
import { ThemeSwitcher } from "./theme-menu";
import { UserAvatar } from "./user-avatar";
import * as m from "@evumi/i18n/messages";
import { AuthPage } from "../features/auth/auth-page";
import { Link, useNavigate } from "@tanstack/react-router";
import { useMemo, type ReactNode } from "react";
import { authClient } from "@evumi/auth/client";
import { Button } from "@evumi/ui/components/button";
import {
	DropdownMenu,
	DropdownMenuTrigger,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator,
} from "@evumi/ui/components/dropdown-menu";
import { Skeleton } from "@evumi/ui/components/skeleton";
import { ErrorState } from "@evumi/ui";
import { ChevronDown, Check, Globe, LockKeyhole, RefreshCw, Settings2, Users } from "lucide-react";
import { TeamAvatar } from "./team-avatar";
import { useWorkspace, type Me } from "../lib/session";
import { EvumiBrand } from "./evumi-brand";

export function useSignedInWorkspace(user: Me["user"]) {
	const workspace = useWorkspace(user.id);
	const organizations = authClient.useListOrganizations();
	const error = workspace.error || organizations.error;
	const me = useMemo<Me | null>(() => {
		if (!workspace.data || !organizations.data) return null;
		const memberships = new Map(workspace.data.teams.map((team) => [team.id, team]));
		const teams = organizations.data.flatMap((organization) => {
			const membership = memberships.get(organization.id);
			return membership
				? [{ id: organization.id, slug: organization.slug, name: organization.name, logo: organization.logo, role: membership.role,
					twoFactorRequired: !!membership.twoFactorRequired, locked: !!membership.locked }]
				: [];
		});
		return { user, teams, isAdmin: workspace.data.isAdmin, sites: workspace.data.sites };
	}, [user, workspace.data, organizations.data]);
	const retry = () => {
		void workspace.refetch();
		void organizations.refetch();
	};
	return { me, isPending: !me && !error, error, retry };
}

export function AuthGate({ children, anonymous }: { children: (me: Me) => ReactNode; anonymous?: ReactNode }) {
	const session = authClient.useSession();
	if (session.isPending && !session.data) return <AuthLoading />;
	if (session.error) return <AuthError error={session.error} retry={() => void session.refetch()} />;
	if (!session.data) return anonymous ?? <AuthPage onSuccess={() => void session.refetch()} />;
	return <WorkspaceGate key={session.data.user.id} user={session.data.user}>{children}</WorkspaceGate>;
}
function WorkspaceGate({ user, children }: { user: Me["user"]; children: (me: Me) => ReactNode }) {
	const { me, error, retry } = useSignedInWorkspace(user);
	if (error) return <AuthError error={error} retry={retry} />;
	if (!me) return <AuthLoading />;
	return children(me);
}
function AuthLoading() {
	return <div className="mx-auto max-w-6xl px-5 py-8">
		<Skeleton className="h-8 w-32" /><Skeleton className="mt-16 h-8 w-48" /><Skeleton className="mt-8 h-48 w-full" />
	</div>;
}
export function AuthError({ error, retry }: { error: { message?: string }; retry: () => void }) {
	return <div className="mx-auto max-w-6xl p-8"><ErrorState error={new Error(error.message || m.could_not_load_your_account_0af80a())} retry={retry} /></div>;
}
function SkipToMainLink() {
	return (
		<a
			href="#main"
			className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 focus:inline-flex focus:min-h-11 focus:items-center focus:rounded-md focus:border focus:border-border focus:bg-background focus:px-4 focus:py-2 focus:text-sm focus:font-medium focus:text-foreground focus:outline-2 focus:outline-ring"
		>
			{m.skip_to_main_content()}
		</a>
	);
}
export function AppFrame({
	me,
	loadingUser,
	onWorkspaceRetry,
	teamId,
	onTeamChange,
	children,
}: {
	me?: Me | null;
	loadingUser?: Me["user"] | null;
	onWorkspaceRetry?: () => void;
	teamId?: string;
	onTeamChange?: (id: string) => void;
	children: ReactNode;
}) {
	const navigate = useNavigate();
	if (!me && loadingUser) return <div className="min-w-0">
		<SkipToMainLink />
		<header className="mx-auto flex h-16 max-w-6xl items-center justify-between gap-2 px-4 sm:h-20 sm:px-8">
			<Link to="/sites" className="shrink-0 text-xl font-semibold tracking-tight sm:text-2xl" aria-label={m.evumi_sites_a98b2b()}><EvumiBrand subtitle /></Link>
			<div className="flex min-w-0 items-center gap-2 sm:gap-5">
				{onWorkspaceRetry ? (
					<Button variant="ghost" size="sm" onClick={onWorkspaceRetry} iconLeft={<RefreshCw className="size-3.5" />}>
						{m.retry_b8784c()}
					</Button>
				) : (
					<Skeleton className="h-8 w-24 sm:w-32" />
				)}
				<UserAvatar user={loadingUser} />
			</div>
		</header>
		<main id="main" tabIndex={-1} className="mx-auto max-w-6xl px-4 pb-16 pt-4 focus:outline-none sm:px-8 sm:pt-7">{children}</main>
	</div>;
	if (!me) return <div className="min-w-0">
		<SkipToMainLink />
		<header className="mx-auto flex h-16 max-w-6xl items-center justify-between gap-2 px-4 sm:h-20 sm:px-8">
			<Link to="/sites" aria-label={m.evumi_home_9ce187()}><EvumiBrand subtitle /></Link>
			<div className="flex shrink-0 items-center gap-1"><ThemeSwitcher /><LanguageSwitcher /><Button asChild variant="outline" className="px-3 sm:px-4"><Link to="/login">{m.sign_in_1e2df9()}</Link></Button></div>
		</header>
		<main id="main" tabIndex={-1} className="mx-auto max-w-6xl px-4 pb-16 pt-4 focus:outline-none sm:px-8 sm:pt-7">{children}</main>
	</div>;
	const team = me.teams.find((t) => t.id === teamId) || me.teams[0];
	return (
		<div className="min-w-0">
			<SkipToMainLink />
			<header className="mx-auto flex h-16 sm:h-20 max-w-6xl items-center justify-between gap-2 px-4 sm:px-8">
				<Link
					{...teamSitesLocation(team)}
					className="shrink-0 text-xl sm:text-2xl font-semibold tracking-tight"
					aria-label={m.evumi_sites_a98b2b()}
				>
					<EvumiBrand subtitle />
				</Link>
				<div className="flex min-w-0 items-center gap-1 sm:gap-5">
					<DropdownMenu>
						<DropdownMenuTrigger asChild>
							<Button variant="ghost" className="min-w-0 max-w-36 shrink gap-1 px-2 sm:max-w-52 sm:gap-2 sm:px-4" aria-label={m.choose_team_value_d9cce4({p0: team?.name || m.my_team_ae2453()})}>
								{team && <TeamAvatar name={team.name} logo={team.logo} />}
								<span className="truncate">{team?.name || m.my_team_ae2453()}</span>
								<ChevronDown className="size-3.5" />
							</Button>
						</DropdownMenuTrigger>
						<DropdownMenuContent align="end" className="evumi-nav-menu">
							<DropdownMenuLabel className="px-2.5 py-1.5 text-xs font-normal normal-case tracking-normal">{m.switch_team_e7dceb()}</DropdownMenuLabel>
							{me.teams.map((t) => (
								<DropdownMenuItem
									key={t.id}
									className="evumi-menu-row" data-current={t.id===team?.id}
									aria-current={t.id === team?.id ? "true" : undefined}
									onSelect={() => {
										if (onTeamChange) onTeamChange(t.id);
										else
											void navigate(teamSitesLocation(t));
									}}
								>
									<TeamAvatar name={t.name} logo={t.logo} />
									{/* The row is a three-column grid; the lock stays inside the name column. */}
									<span className="flex min-w-0 flex-1 items-center gap-1.5">
										<span className="truncate">{t.name}</span>
										{t.locked && <LockKeyhole className="size-3.5 shrink-0 text-muted-foreground" role="img" aria-label={m.team_two_factor_locked_label()} />}
									</span>
									{t.id === team?.id ? <Check className="size-4 text-primary" /> : <span/>}
								</DropdownMenuItem>
							))}
							<DropdownMenuSeparator />
							{team && !team.locked && ["owner", "admin"].includes(team.role) && <>
								<DropdownMenuItem asChild className="evumi-menu-row"><Link to="/teams/$teamId/settings" params={{teamId:team.id}} activeOptions={{exact:true}}><Settings2 className="size-4"/><span>{m.team_settings_d44e0d()}</span></Link></DropdownMenuItem>
								<DropdownMenuItem asChild className="evumi-menu-row"><Link to="/teams/$teamId/settings/$section" params={{teamId:team.id,section:"members"}} activeOptions={{exact:true}}><Users className="size-4"/><span>{m.team_members_2e6bfe()}</span></Link></DropdownMenuItem>
								<DropdownMenuSeparator />
							</>}
							<DropdownMenuItem asChild className="evumi-menu-row">
								<Link {...teamSitesLocation(team)}>
									<Globe className="size-4" />
									<span>{m.team_sites_label()}</span><span/></Link>
							</DropdownMenuItem>
						</DropdownMenuContent>
					</DropdownMenu>
                    <AccountMenu me={me} teamId={team?.id}/>
				</div>
			</header>
			<main
				id="main"
				tabIndex={-1}
				className="mx-auto max-w-6xl px-4 pb-16 pt-4 focus:outline-none sm:pt-7 sm:px-8"
			>
				{children}
			</main>
		</div>
	);
}
