import { AuthPage } from "../features/auth/auth-page";
import { Link, useNavigate } from "@tanstack/react-router";
import { useQueryClient } from "@tanstack/react-query";
import { useState, type ReactNode, type FormEvent } from "react";
import { authClient } from "@evumi/auth/client";
import { Button } from "@evumi/ui/components/button";
import { Input } from "@evumi/ui/components/input";
import { Label } from "@evumi/ui/components/label";
import { Avatar, AvatarFallback } from "@evumi/ui/components/avatar";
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
import { ChevronDown, LogOut, Moon, Check, Globe, KeyRound } from "lucide-react";
import { ApiError } from "../lib/api";
import { useMe, type Me } from "../lib/session";
import { EvumiBrand } from "./evumi-brand";

export function AuthGate({ children }: { children: (me: Me) => ReactNode }) {
	const query = useMe();
	if (query.isPending)
		return (
			<div className="mx-auto max-w-6xl px-5 py-8">
				<Skeleton className="h-8 w-32" />
				<Skeleton className="mt-16 h-8 w-48" />
				<Skeleton className="mt-8 h-48 w-full" />
			</div>
		);
	if (query.error instanceof ApiError && query.error.status === 401)
		return (
			<AuthPage
				onSuccess={() => {
					void query.refetch();
				}}
			/>
		);
	if (query.error)
		return (
			<div className="mx-auto max-w-6xl p-8">
				<ErrorState
					error={query.error}
					retry={() => {
						void query.refetch();
					}}
				/>
			</div>
		);
	return children(query.data!);
}
export function AppFrame({
	me,
	teamId,
	onTeamChange,
	children,
}: {
	me: Me;
	teamId?: string;
	onTeamChange?: (id: string) => void;
	children: ReactNode;
}) {
	const client = useQueryClient();
	const navigate = useNavigate();
	const team = me.teams.find((t) => t.id === teamId) || me.teams[0];
	return (
		<div className="min-h-dvh">
			<header className="mx-auto flex h-16 sm:h-20 max-w-6xl items-center justify-between gap-2 px-4 sm:px-8">
				<Link
					to="/sites"
					className="shrink-0 text-xl sm:text-2xl font-semibold tracking-tight"
					aria-label="Evumi 站点首页"
				>
					<EvumiBrand subtitle />
				</Link>
				<div className="flex items-center gap-2 sm:gap-5">
					<DropdownMenu>
						<DropdownMenuTrigger asChild>
							<Button variant="ghost" className="max-w-24 sm:max-w-44 gap-2">
								<span className="truncate">{team?.name || "我的团队"}</span>
								<ChevronDown className="size-3.5" />
							</Button>
						</DropdownMenuTrigger>
						<DropdownMenuContent align="end" className="w-56">
							<DropdownMenuLabel>团队</DropdownMenuLabel>
							{me.teams.map((t) => (
								<DropdownMenuItem
									key={t.id}
									onSelect={() => {
										if (onTeamChange) onTeamChange(t.id);
										else
											void navigate({ to: "/sites", search: { team: t.id } });
									}}
								>
									<span className="flex-1">{t.name}</span>
									{t.id === team?.id && <Check className="size-4" />}
								</DropdownMenuItem>
							))}
							<DropdownMenuSeparator />
							<DropdownMenuItem asChild>
								<Link to="/sites">
									<Globe />
									全部站点
								</Link>
							</DropdownMenuItem>
						</DropdownMenuContent>
					</DropdownMenu>
					<DropdownMenu>
						<DropdownMenuTrigger asChild>
							<Button
								variant="ghost"
								size="icon"
								className="size-9 rounded-full"
								aria-label="账户菜单"
							>
								<Avatar className="size-8">
									<AvatarFallback className="bg-muted text-xs">
										{me.user.name.slice(0, 1)}
									</AvatarFallback>
								</Avatar>
							</Button>
						</DropdownMenuTrigger>
						<DropdownMenuContent align="end" className="w-60">
							<DropdownMenuLabel>
								<div className="font-medium normal-case tracking-normal">
									{me.user.name}
								</div>
								<div className="mt-1 truncate text-xs font-normal normal-case tracking-normal text-muted-foreground">
									{me.user.email}
								</div>
							</DropdownMenuLabel>
							<DropdownMenuSeparator />
							<DropdownMenuItem asChild><Link to="/settings/api-keys" search={{team:team?.id}}><KeyRound/>API 密钥</Link></DropdownMenuItem>
							<DropdownMenuItem
								onSelect={() => {
									const dark =
										document.documentElement.classList.toggle("dark");
									localStorage.setItem("evumi-theme", dark ? "dark" : "light");
								}}
							>
								<Moon />
								切换明暗主题
							</DropdownMenuItem>
							<DropdownMenuItem
								onSelect={async () => {
									await authClient.signOut();
									client.clear();
									window.location.assign("/sites");
								}}
							>
								<LogOut />
								退出登录
							</DropdownMenuItem>
						</DropdownMenuContent>
					</DropdownMenu>
				</div>
			</header>
			<main
				id="main"
				className="mx-auto max-w-6xl px-4 pb-16 pt-4 sm:pt-7 sm:px-8"
			>
				{children}
			</main>
		</div>
	);
}
