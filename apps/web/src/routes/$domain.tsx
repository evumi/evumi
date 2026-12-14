import { createFileRoute, Outlet, useParams } from "@tanstack/react-router";
import { SiteScreen } from "../features/site-screen";
import { siteRouteOptions, type SiteView } from "../lib/site-routes";

export const Route = createFileRoute("/$domain")({
  ...siteRouteOptions,
  component: DomainSiteLayout,
});

function DomainSiteLayout() {
  const { view, section, source } = useParams({ strict: false }) as {
    view?: SiteView;
    section?: string;
    source?: "csv" | "umami" | "ce" | "ga4";
  };
  const resolvedView: SiteView = source || section ? "settings" : view ?? "overview";
  const resolvedSection = source ? "imports" : section ?? "general";
  const resolvedSource = source ?? "csv";
  return (
    <>
      <SiteScreen view={resolvedView} section={resolvedSection} source={resolvedSource} />
      <Outlet />
    </>
  );
}
