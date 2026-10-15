import { createFileRoute, Link } from "@tanstack/react-router";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "@evumi/ui/components/button";
import { Input } from "@evumi/ui/components/input";
import { Label } from "@evumi/ui/components/label";
import {
	Select,
	SelectTrigger,
	SelectContent,
	SelectItem,
	SelectValue,
} from "@evumi/ui/components/select";
import { Card, CardContent } from "@evumi/ui/components/card";
import { ErrorState } from "@evumi/ui";
import { ArrowLeft, ArrowRight } from "lucide-react";
import type { Site } from "@evumi/shared";
import { api } from "../lib/api";
import type { Me } from "../lib/session";
import { AuthGate, AppFrame } from "../components/app-frame";
export const Route = createFileRoute("/sites/new")({
	validateSearch: (s: Record<string, unknown>) => ({
		team: typeof s.team === "string" ? s.team : "",
	}),
	component: () => <AuthGate>{(me) => <NewSite me={me} />}</AuthGate>,
});
function NewSite({ me }: { me: Me }) {
	const search = Route.useSearch(),
		navigate = Route.useNavigate(),
		client = useQueryClient();
	const teams = me.teams.filter((t) => ["owner", "admin"].includes(t.role));
	const [teamId, setTeamId] = useState(
			teams.find((t) => t.id === search.team)?.id || teams[0]?.id || "",
		),
		[domain, setDomain] = useState(""),
		[timezone, setTimezone] = useState("Asia/Shanghai");
	const save = useMutation({
		mutationFn: () => api<Site>("/api/sites", { teamId, domain, timezone }),
		onSuccess: async (site) => {
			await client.invalidateQueries({ queryKey: ["workspace"] });
			void navigate({
				to: "/$domain/settings/$section",
				params: { domain: site.domain, section: "general" },
				search: {},
			});
		},
	});
	return (
		<AppFrame me={me} teamId={teamId}>
			<div className="mx-auto max-w-lg">
				<Button
					asChild
					variant="ghost"
					size="sm"
					className="-ml-3 mb-6 text-muted-foreground"
				>
					<Link to="/sites">
						<ArrowLeft />
						返回站点列表
					</Link>
				</Button>
				<h1 className="text-2xl font-semibold tracking-tight">添加网站</h1>
				<p className="mt-2 text-sm text-muted-foreground">
					设置网站域名和报表时区，然后安装统计脚本。
				</p>
				<Card className="mt-7">
					<CardContent>
						<form
							className="grid gap-6"
							onSubmit={(e) => {
								e.preventDefault();
								save.mutate();
							}}
						>
							<div className="grid gap-2">
								<Label htmlFor="new-domain">网站域名</Label>
								<Input
									id="new-domain"
									placeholder="example.com"
									autoComplete="url"
									required
									value={domain}
									onChange={(e) => setDomain(e.target.value)}
								/>
								<p className="text-xs text-muted-foreground">
									无需填写 https://，例如 example.com。
								</p>
							</div>
							<div className="grid gap-2">
								<Label htmlFor="new-team">所属团队</Label>
								<Select value={teamId} onValueChange={setTeamId}>
									<SelectTrigger id="new-team">
										<SelectValue placeholder="选择团队" />
									</SelectTrigger>
									<SelectContent>
										{teams.map((t) => (
											<SelectItem key={t.id} value={t.id}>
												{t.name}
											</SelectItem>
										))}
									</SelectContent>
								</Select>
							</div>
							<div className="grid gap-2">
								<Label htmlFor="new-timezone">报表时区</Label>
								<Select value={timezone} onValueChange={setTimezone}>
									<SelectTrigger id="new-timezone">
										<SelectValue />
									</SelectTrigger>
									<SelectContent>
										{[
											"Asia/Shanghai",
											"Asia/Hong_Kong",
											"Asia/Tokyo",
											"Asia/Singapore",
											"UTC",
											"Europe/London",
											"Europe/Berlin",
											"America/New_York",
											"America/Los_Angeles",
										].map((tz) => (
											<SelectItem value={tz} key={tz}>
												{tz}
											</SelectItem>
										))}
									</SelectContent>
								</Select>
								<p className="text-xs text-muted-foreground">
									按此时区划分每天的访问数据。
								</p>
							</div>
							{save.error && <ErrorState error={save.error} />}
							<Button
								disabled={!teamId || save.isPending}
								className="mt-1 w-full"
							>
								{save.isPending ? "保存中…" : "添加网站并继续"}
								<ArrowRight />
							</Button>
						</form>
					</CardContent>
				</Card>
			</div>
		</AppFrame>
	);
}
