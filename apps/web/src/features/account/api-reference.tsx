import { Link } from "@tanstack/react-router";
import * as m from "@evumi/i18n/messages";
import { copyText } from "../../lib/feedback";
import { useState } from "react";
import { apiEndpoints, apiErrors, statsExamples } from "@evumi/shared";
import { Button } from "@evumi/ui/components/button";
import { Label } from "@evumi/ui/components/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@evumi/ui/components/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@evumi/ui/components/tabs";
import type { Me } from "../../lib/session";
import { SettingsSection, Feedback } from "./settings-shared";

function exampleName(name: string) {
	switch (name) {
		case "Today overview": return m.api_ref_example_today_overview();
		case "Countries": return m.api_ref_example_countries();
		case "App, OS and version": return m.api_ref_example_app_os_version();
		case "Events and properties": return m.api_ref_example_events_properties();
		case "Hourly trend": return m.api_ref_example_hourly_trend();
		default: return name;
	}
}

function scopeLabel(scope: string) {
	switch (scope) {
		case "Stats / Sites": return m.api_ref_scope_stats_sites();
		case "Sites": return m.api_ref_scope_sites();
		case "Sites · Team-wide": return m.api_ref_scope_sites_team_wide();
		case "Sites · Owner": return m.api_ref_scope_sites_owner();
		default: return scope;
	}
}

function endpointDescription(method: string, path: string, fallback: string) {
	switch (`${method} ${path}`) {
		case "POST /api/v2/query": return m.api_ref_ep_v2_query();
		case "GET /api/v1/stats/realtime/visitors": return m.api_ref_ep_realtime_visitors();
		case "GET /api/v1/stats/aggregate": return m.api_ref_ep_aggregate();
		case "GET /api/v1/stats/timeseries": return m.api_ref_ep_timeseries();
		case "GET /api/v1/stats/breakdown": return m.api_ref_ep_breakdown();
		case "GET /api/v1/sites": return m.api_ref_ep_list_sites();
		case "POST /api/v1/sites": return m.api_ref_ep_create_site();
		case "GET /api/v1/sites/teams": return m.api_ref_ep_list_teams();
		case "GET /api/v1/sites/{site_id}": return m.api_ref_ep_get_site();
		case "PUT /api/v1/sites/{site_id}": return m.api_ref_ep_update_site();
		case "GET /api/v1/sites/goals": return m.api_ref_ep_list_goals();
		case "PUT /api/v1/sites/goals": return m.api_ref_ep_create_goal();
		case "DELETE /api/v1/sites/goals/{goal_id}": return m.api_ref_ep_delete_goal();
		case "GET /api/v1/sites/custom-props": return m.api_ref_ep_list_props();
		case "PUT /api/v1/sites/custom-props": return m.api_ref_ep_enable_prop();
		case "DELETE /api/v1/sites/custom-props/{property}": return m.api_ref_ep_delete_prop();
		case "GET /api/v1/sites/guests": return m.api_ref_ep_list_guests();
		case "GET /api/v1/sites/annotations": return m.api_ref_ep_list_annotations();
		case "POST /api/v1/sites/annotations": return m.api_ref_ep_create_annotation();
		case "PUT /api/v1/sites/annotations/{annotation_id}": return m.api_ref_ep_update_annotation();
		case "DELETE /api/v1/sites/annotations/{annotation_id}": return m.api_ref_ep_delete_annotation();
		default: return fallback;
	}
}

function errorReason(code: string, fallback: string) {
	switch (code) {
		case "400": return m.api_ref_err_400();
		case "401": return m.api_ref_err_401();
		case "403": return m.api_ref_err_403();
		case "404": return m.api_ref_err_404();
		case "409": return m.api_ref_err_409();
		case "422": return m.api_ref_err_422();
		case "429": return m.api_ref_err_429();
		case "502 / 503": return m.api_ref_err_502_503();
		default: return fallback;
	}
}

function Code({ text }: { text: string }) {
	const [copied, setCopied] = useState(false), [error, setError] = useState("");
	return (
		<div className="min-w-0 space-y-2">
			<div className="flex justify-end">
				<Button
					variant="ghost"
					size="sm"
					onClick={async () => {
						try {
							await copyText(text);
							setCopied(true);
							setError("");
						} catch {
							setError(m.copy_failed_select_the_code_b85600());
						}
					}}
				>
					{copied ? m.copied_8f6f8d() : m.api_ref_copy_code()}
				</Button>
			</div>
			<pre className="max-h-96 overflow-auto rounded-md bg-muted/60 p-4 text-xs leading-6">
				<code>{text}</code>
			</pre>
			<Feedback error={error} />
		</div>
	);
}

export function ApiReference({ sites }: { sites: Me["sites"] }) {
	const [siteId, setSiteId] = useState(sites[0]?.id || ""), [sample, setSample] = useState("0"), [language, setLanguage] = useState("curl");
	const site = sites.find((s) => s.id === siteId)?.domain || sites[0]?.domain || "example.com";
	const origin = typeof window === "undefined" ? "https://stats.example.com" : window.location.origin,
		examples = statsExamples(site),
		body = JSON.stringify(examples[Number(sample)]!.body, null, 2);
	const curl = `curl --request POST '${origin}/api/v2/query' \\\n  --header "Authorization: Bearer $EVUMI_API_KEY" \\\n  --header 'Content-Type: application/json' \\\n  --data '${body}'`;
	const js = `// Run on the server, for example Bun / Node.js. Read EVUMI_API_KEY from the environment.\nconst response = await fetch('${origin}/api/v2/query', {\n  method: 'POST',\n  headers: {\n    Authorization: \`Bearer \${process.env.EVUMI_API_KEY}\`,\n    'Content-Type': 'application/json',\n  },\n  body: JSON.stringify(${body}),\n});\nif (!response.ok) throw new Error(\`Evumi API \${response.status}: \${await response.text()}\`);\nconst { results, query, meta } = await response.json();\nconsole.log(results, query.metrics, meta);`;
	return (
		<div className="mt-8 space-y-6">
			<SettingsSection title={m.api_ref_title()} description={m.api_ref_description()}>
				<div className="mb-6 flex flex-wrap gap-3">
					<Button asChild variant="outline"><Link to="/docs">{m.api_ref_full_docs()}</Link></Button>
					<Button asChild variant="outline"><a href="/api/openapi.json" download="evumi-openapi.json">{m.api_ref_download_openapi()}</a></Button>
					<Button asChild variant="ghost"><a href="/api/openapi.json" target="_blank" rel="noreferrer">{m.api_ref_view_spec()}</a></Button>
				</div>
				<Tabs defaultValue="examples">
					<TabsList className="h-auto flex-wrap">
						<TabsTrigger value="examples">{m.api_ref_tab_examples()}</TabsTrigger>
						<TabsTrigger value="endpoints">{m.api_ref_tab_endpoints()}</TabsTrigger>
						<TabsTrigger value="rules">{m.api_ref_tab_rules()}</TabsTrigger>
					</TabsList>
					<TabsContent value="examples" className="mt-6 space-y-5">
						<div className="flex flex-wrap gap-4">
							{sites.length > 0 && (
								<div className="min-w-0 space-y-2">
									<Label htmlFor="example-site">{m.api_ref_site()}</Label>
									<Select value={siteId || sites[0]?.id} onValueChange={setSiteId}>
										<SelectTrigger id="example-site" className="w-full sm:w-60"><SelectValue /></SelectTrigger>
										<SelectContent>{sites.map((s) => <SelectItem key={s.id} value={s.id}>{s.domain}</SelectItem>)}</SelectContent>
									</Select>
								</div>
							)}
							<div className="space-y-2">
								<Label htmlFor="example-query">{m.api_ref_query()}</Label>
								<Select value={sample} onValueChange={setSample}>
									<SelectTrigger id="example-query" className="w-48"><SelectValue /></SelectTrigger>
									<SelectContent>{examples.map((example, i) => <SelectItem value={String(i)} key={i}>{exampleName(example.name)}</SelectItem>)}</SelectContent>
								</Select>
							</div>
							<div className="space-y-2">
								<Label htmlFor="example-language">{m.api_ref_language()}</Label>
								<Select value={language} onValueChange={setLanguage}>
									<SelectTrigger id="example-language" className="w-40"><SelectValue /></SelectTrigger>
									<SelectContent>
										<SelectItem value="curl">cURL</SelectItem>
										<SelectItem value="js">JavaScript</SelectItem>
									</SelectContent>
								</Select>
							</div>
						</div>
						<p className="text-sm leading-6 text-muted-foreground">
							{m.api_ref_env_note_before()} <code>EVUMI_API_KEY</code>{m.api_ref_env_note_after()}
						</p>
						<Code key={sample + language + site} text={language === "curl" ? curl : js} />
						<h3 className="text-sm font-medium">{m.api_ref_reading_response()}</h3>
						<p className="text-sm leading-6 text-muted-foreground">
							{m.api_ref_response_before()} <code>dimensions</code>, <code>metrics</code> {m.api_ref_response_mid()} <code>[12, 28]</code> {m.api_ref_response_after()}
						</p>
					</TabsContent>
					<TabsContent value="endpoints" className="mt-6 space-y-5">
						<p className="text-sm leading-6 text-muted-foreground">{m.api_ref_endpoints_intro()}</p>
						<div className="overflow-x-auto">
							<table className="w-full text-left text-sm">
								<thead>
									<tr className="border-b border-border text-xs text-muted-foreground">
										<th className="py-3 pr-4 font-medium">{m.api_ref_col_endpoint()}</th>
										<th className="py-3 pr-4 font-medium">{m.api_ref_col_purpose()}</th>
										<th className="py-3 font-medium">{m.api_ref_col_permission()}</th>
									</tr>
								</thead>
								<tbody>
									{apiEndpoints.map(([method, path, scope, description]) => (
										<tr key={method + path} className="border-b border-border last:border-0">
											<td className="whitespace-nowrap py-3 pr-4 font-mono text-xs"><span className="mr-2 text-primary">{method}</span>{path}</td>
											<td className="min-w-36 py-3 pr-4">{endpointDescription(method, path, description)}</td>
											<td className="min-w-32 py-3 text-muted-foreground">{scopeLabel(scope)}</td>
										</tr>
									))}
								</tbody>
							</table>
						</div>
						<p className="text-xs leading-5 text-muted-foreground">{m.api_ref_endpoints_note()}</p>
						<Code text={`curl '${origin}/api/v1/sites?limit=50' \\\n  --header "Authorization: Bearer $EVUMI_API_KEY"\n\n# Sites key: create an event goal\ncurl --request PUT '${origin}/api/v1/sites/goals' \\\n  --header "Authorization: Bearer $EVUMI_API_KEY" \\\n  --header 'Content-Type: application/json' \\\n  --data '${JSON.stringify({ site_id: site, goal_type: "event", event_name: "Signup" })}'`} />
					</TabsContent>
					<TabsContent value="rules" className="mt-6 space-y-6">
						<dl className="space-y-4 text-sm leading-6">
							<div>
								<dt className="font-medium">{m.api_ref_rules_time_title()}</dt>
								<dd className="text-muted-foreground">{m.api_ref_rules_time_body()}</dd>
							</div>
							<div>
								<dt className="font-medium">{m.api_ref_rules_dims_title()}</dt>
								<dd className="text-muted-foreground">{m.api_ref_rules_dims_body()}</dd>
							</div>
							<div>
								<dt className="font-medium">{m.api_ref_rules_metrics_title()}</dt>
								<dd className="text-muted-foreground">{m.api_ref_rules_metrics_body()}</dd>
							</div>
							<div>
								<dt className="font-medium">{m.api_ref_rules_limits_title()}</dt>
								<dd className="text-muted-foreground">{m.api_ref_rules_limits_body()}</dd>
							</div>
						</dl>
						<div className="divide-y divide-border">
							{apiErrors.map(([code, reason]) => (
								<div key={code} className="flex gap-5 py-3 text-sm">
									<code className="w-20 shrink-0 font-medium">{code}</code>
									<span className="text-muted-foreground">{errorReason(code, reason)}</span>
								</div>
							))}
						</div>
						<p className="text-xs text-muted-foreground">
							{m.api_ref_errors_note_prefix()}{" "}<code>{'{"error":"…"}'}</code>{m.api_ref_errors_note_suffix()}
						</p>
					</TabsContent>
				</Tabs>
			</SettingsSection>
		</div>
	);
}
