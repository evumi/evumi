import { createFileRoute } from "@tanstack/react-router";
import { getLocale } from "@evumi/i18n";
import { LandingPage } from "../features/landing/landing-page";
import { reportDescription, reportTitle } from "../features/landing/report-i18n";

export const Route = createFileRoute("/")({
  head: () => ({ meta: [
    { title: reportTitle(getLocale()) },
    { name: "description", content: reportDescription(getLocale()) },
  ] }),
  component: LandingPage,
});
