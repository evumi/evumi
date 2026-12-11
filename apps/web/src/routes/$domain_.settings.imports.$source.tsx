import { createFileRoute } from "@tanstack/react-router";
import { SiteScreen } from "../features/site-screen";
import { siteRouteOptions } from "../lib/site-routes";
export const Route = createFileRoute("/$domain_/settings/imports/$source")({ ...siteRouteOptions, component: ImportRoute });
function ImportRoute() { const { source } = Route.useParams(); return <SiteScreen view="settings" section="imports" source={source as "umami" | "ce" | "ga4"} />; }
