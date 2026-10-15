import { createFileRoute } from "@tanstack/react-router";
import { SiteScreen } from "../features/site-screen";
import { siteRouteOptions } from "../lib/site-routes";
export const Route = createFileRoute("/$domain_/settings/$section")({ ...siteRouteOptions, component: SettingsRoute });
function SettingsRoute() { const { section } = Route.useParams(); return <SiteScreen view="settings" section={section} />; }
