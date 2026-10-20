import { createFileRoute } from "@tanstack/react-router";
import { SiteScreen } from "../features/site-screen";
import { siteRouteOptions } from "../lib/site-routes";
export const Route = createFileRoute("/share/$publicSiteId")({ ...siteRouteOptions, component: SiteScreen });
