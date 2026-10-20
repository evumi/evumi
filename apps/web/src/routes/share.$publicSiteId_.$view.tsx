import { createFileRoute } from "@tanstack/react-router";
import { SiteScreen } from "../features/site-screen";
import { siteRouteOptions, type SiteView } from "../lib/site-routes";
export const Route = createFileRoute("/share/$publicSiteId_/$view")({ ...siteRouteOptions, component: Report });
function Report() {
  const { view } = Route.useParams();
  return <SiteScreen view={view as SiteView} />;
}
