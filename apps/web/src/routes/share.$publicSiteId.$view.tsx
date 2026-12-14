import { createFileRoute } from "@tanstack/react-router";
import { noIndexHead } from "../lib/route-meta";
export const Route = createFileRoute("/share/$publicSiteId/$view")({ head: noIndexHead, component: () => null });
