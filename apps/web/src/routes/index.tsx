import { createFileRoute } from "@tanstack/react-router";
import { getLocale } from "@evumi/i18n";
import { LandingPage } from "../features/landing/landing-page";
import { reportDescription, reportTitle } from "../features/landing/report-i18n";

export const Route = createFileRoute("/")({
  head: () => {
    const locale = getLocale();
    const title = reportTitle(locale);
    const description = reportDescription(locale);
    return {
      meta: [
        { title },
        { name: "description", content: description },
        { property: "og:title", content: title },
        { property: "og:description", content: description },
        { name: "twitter:title", content: title },
        { name: "twitter:description", content: description },
      ],
    };
  },
  component: LandingPage,
});
