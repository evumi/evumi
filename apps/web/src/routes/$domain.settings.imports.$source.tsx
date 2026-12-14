import { createFileRoute } from "@tanstack/react-router";
import { noIndexHead } from "../lib/route-meta";
export const Route = createFileRoute("/$domain/settings/imports/$source")({ head: noIndexHead, component: () => null });
