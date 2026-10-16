import * as m from "@evumi/i18n/messages";
import { copyText } from "../../lib/feedback";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@evumi/ui/components/button";
import { Card, CardContent } from "@evumi/ui/components/card";
import { Skeleton } from "@evumi/ui/components/skeleton";
import { ErrorState } from "@evumi/ui";
import {
  Copy,
  Download,
  ChevronDown,
  ChevronUp,
  ArrowRight,
} from "lucide-react";
import { api } from "../../lib/api";

type IntegrationSkill = {
  filename: string;
  installPath: string;
  sdkVersion: string;
  mcpEndpoint: string;
  markdown: string;
};

export function AiIntegration({
  siteId,
  onSection,
}: {
  siteId: string;
  onSection: (section: string) => void;
}) {
  const [preview, setPreview] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [error, setError] = useState("");
  const query = useQuery({
    queryKey: ["site-settings", siteId, "integration-skill"],
    queryFn: () =>
      api<IntegrationSkill>(`/api/sites/${siteId}/settings/integration-skill`),
    staleTime: 0,
  });
  async function copy(text: string, message: string) {
    try {
      await copyText(text);
      setFeedback(message);
      setError("");
    } catch {
      setFeedback("");
      setError(m.copy_failed_download_the_file_01cc15());
    }
  }
  if (query.error)
    return (
      <ErrorState error={query.error} retry={() => void query.refetch()} />
    );
  if (!query.data) return <Skeleton className="h-80" />;
  const skill = query.data;
  return (
    <div className="space-y-6">
      <Card className="gap-0 py-0">
        <CardContent className="p-5 sm:p-6">
          <header className="border-b border-border pb-5">
            <h2 className="text-base font-medium">{m.let_ai_connect_your_project_f6bd15()}</h2>
            <p className="mt-1.5 text-sm leading-6 text-muted-foreground">
              {m.add_the_integration_skill_to_3cc01d()} </p>
          </header>
          <div className="space-y-5 pt-5">
            <div className="flex flex-wrap items-center gap-2">
              <Button
                iconLeft={<Copy />}
                onClick={() => void copy(skill.markdown, m.full_skill_md_copied_ae97c5())}
              >
                {m.copy_skill_e399c7()} </Button>
              <Button asChild variant="outline" iconLeft={<Download />}>
                <a
                  href={`/api/sites/${siteId}/settings/integration-skill/download`}
                  download="SKILL.md"
                >
                  {m.download_skill_md_ac3b0e()} </a>
              </Button>
            </div>
            <p className="text-xs leading-5 text-muted-foreground">
              {m.includes_this_domain_sdk_6f1701()} {skill.sdkVersion}{m.collection_settings_geographic_reporting_definitions_1632f4()} </p>
            <ol className="space-y-5 text-sm leading-6">
              <li>
                <h3 className="font-medium">{m.ui_1_add_it_to_your_dcfcb8()}</h3>
                <p className="mt-1 text-muted-foreground">
                  {m.tools_supporting_agent_skills_including_e31c4f()} </p>
                <div className="mt-2 flex min-w-0 items-center gap-2 rounded-md bg-muted p-3">
                  <code className="min-w-0 flex-1 break-all text-xs leading-5">
                    {skill.installPath}
                  </code>
                  <Button
                    size="icon-32"
                    variant="ghost"
                    aria-label={m.copy_skill_installation_path_c9fe1f()}
                    onClick={() =>
                      void copy(skill.installPath, m.installation_path_copied_056c6f())
                    }
                  >
                    <Copy />
                  </Button>
                </div>
                <p className="mt-2 text-xs leading-5 text-muted-foreground">
                  {m.for_claude_code_use_claude_11349b()} </p>
              </li>
              <li>
                <h3 className="font-medium">{m.ui_2_ask_ai_to_integrate_8981d0()}</h3>
                <p className="mt-1 text-muted-foreground">
                  {m.use_the_evumi_integration_skill_9c51a1()} </p>
                <p className="mt-2 text-xs leading-5 text-muted-foreground">
                  {m.supports_next_js_tanstack_react_8f6989()} </p>
              </li>
              <li>
                <h3 className="font-medium">{m.ui_3_connect_mcp_to_query_697372()}</h3>
                <p className="mt-1 text-muted-foreground">
                  {m.add_the_following_url_to_7e167f()} </p>
                <div className="mt-2 flex min-w-0 items-center gap-2 rounded-md bg-muted p-3">
                  <code className="min-w-0 flex-1 break-all text-xs leading-5">
                    {skill.mcpEndpoint}
                  </code>
                  <Button
                    size="icon-32"
                    variant="ghost"
                    aria-label={m.copy_the_ai_integration_mcp_d6ccc1()}
                    onClick={() =>
                      void copy(skill.mcpEndpoint, m.mcp_url_copied_233cf6())
                    }
                  >
                    <Copy />
                  </Button>
                </div>
                <Button
                  variant="link"
                  className="mt-2 px-0"
                  iconRight={<ArrowRight />}
                  onClick={() => onSection("mcp")}
                >
                  {m.connect_and_manage_mcp_authorizations_ad63c2()} </Button>
                <p className="text-xs leading-5 text-muted-foreground">
                  {m.requires_a_remote_mcp_client_354b68()} </p>
              </li>
            </ol>
            {feedback && (
              <p role="status" className="text-sm text-success">
                {feedback}
              </p>
            )}
            {error && (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            )}
            <div className="border-t border-border pt-4">
              <Button
                variant="ghost"
                className="justify-start px-0"
                iconRight={preview ? <ChevronUp /> : <ChevronDown />}
                aria-expanded={preview}
                aria-controls="integration-skill-preview"
                onClick={() => setPreview(!preview)}
              >
                {preview ? m.collapse_skill_848957() : m.preview_skill_361230()}
              </Button>
              {preview && (
                <pre
                  id="integration-skill-preview"
                  tabIndex={0}
                  aria-label={m.skill_md_content_69d045()}
                  className="mt-3 max-h-[480px] overflow-auto rounded-md bg-muted p-4 text-xs leading-6"
                >
                  <code>{skill.markdown}</code>
                </pre>
              )}
            </div>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
