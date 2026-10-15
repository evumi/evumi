import { createFileRoute } from "@tanstack/react-router";
import { SiteScreen } from "../features/site-screen";
import { siteRouteOptions } from "../lib/site-routes";
export const Route = createFileRoute("/$domain")({ ...siteRouteOptions, component: SiteScreen });
