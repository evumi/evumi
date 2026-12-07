import { createFileRoute } from "@tanstack/react-router";
import { AuthPage } from "../features/auth/auth-page";
import { noIndexHead } from "../lib/route-meta";
export const Route = createFileRoute("/login")({
  head: noIndexHead,
  component: () => <AuthPage />,
});
