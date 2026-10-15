import { createFileRoute } from "@tanstack/react-router";
import { SiteScreen } from "../features/site-screen";
import { siteRouteOptions, type SiteView } from "../lib/site-routes";
export const Route = createFileRoute("/$domain_/$view")({ ...siteRouteOptions, component: ReportRoute });
function ReportRoute() { const { view } = Route.useParams(); return <SiteScreen view={view as SiteView} />; }
