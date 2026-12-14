import { readFileSync } from "node:fs";
import { sitePreferences, type ControlDatabase } from "@evumi/db";
import trackerPackage from "../../../../packages/tracker/package.json";

const template = readFileSync(
  new URL("../../../../skills/evumi-integration/SKILL.md", import.meta.url),
  "utf8",
);
const startMarker = "<!-- EVUMI_CONTEXT_START -->";
const endMarker = "<!-- EVUMI_CONTEXT_END -->";

export function integrationSkill(
  db: ControlDatabase,
  userId: string,
  siteId: string,
  appUrl: string,
) {
  const site = db.site(userId, siteId);
  const prefs = sitePreferences(db, site.id);
  const origin = new URL(appUrl).origin;
  const scriptFlags = prefs.trackerFeatures
    .filter((feature) => feature !== "web-vitals" && feature !== "js-errors")
    .sort();
  const context = {
    siteId: site.id,
    teamId: site.teamId,
    teamNotificationsUrl: `${origin}/teams/${site.teamId}/settings/notifications`,
    domain: site.domain,
    timezone: site.timezone,
    sdkVersion: trackerPackage.version,
    sdkPackage: `${trackerPackage.name}@${trackerPackage.version}`,
    sdkRegistry: "https://registry.npmjs.org",
    sdkInstallUrl: `${origin}/sdk/evumi-tracker-${trackerPackage.version}.tgz`,
    eventEndpoint: `${origin}/api/event`,
    mcpEndpoint: `${origin}/api/mcp`,
    legacyScriptUrl: `${origin}/js/script${scriptFlags.length ? "." + scriptFlags.join(".") : ""}.js`,
    trackerOptions: {
      domain: site.domain,
      apiHost: origin,
      identity: prefs.visitorIdentity,
      outboundLinks: prefs.trackerFeatures.includes("outbound-links"),
      fileDownloads: prefs.trackerFeatures.includes("file-downloads"),
      ...(prefs.trackerFeatures.includes("web-vitals") ? { webVitals: true } : {}),
      ...(prefs.trackerFeatures.includes("js-errors") ? { errors: { auto: true } } : {}),
    },
    collectionEnabled: prefs.collectionEnabled,
    allowAllDomains: prefs.allowAllDomains,
    allowedDomains: prefs.allowedDomains,
    crossDomain: prefs.crossDomain,
    clientRevenue: prefs.clientRevenue,
  };
  // Configuration stays inside JSON, including unusual allowed hostname characters.
  const json = JSON.stringify(context, null, 2)
    .replaceAll("`", "\\u0060")
    .replaceAll("<", "\\u003c");
  const start = template.indexOf(startMarker),
    end = template.indexOf(endMarker);
  if (start < 0 || end <= start)
    throw new Error("Invalid integration skill template");
  const markdown =
    template.slice(0, start) +
    "```json\n" +
    json +
    "\n```\n" +
    template.slice(end + endMarker.length);
  return {
    filename: "SKILL.md",
    installPath: ".agents/skills/evumi-integration/SKILL.md",
    sdkVersion: trackerPackage.version,
    mcpEndpoint: context.mcpEndpoint,
    markdown,
  };
}
