import { memo, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { authClient } from "@evumi/auth/client";
import { getLocale, type Locale } from "@evumi/i18n";
import * as m from "@evumi/i18n/messages";
import { LanguageSwitcher } from "../../components/language-menu";
import { createReportTranslator } from "./report-i18n";
import { initializeReport } from "./report-motion";
import markup from "./report-markup.html?raw";
import metadata from "../../../../../package.json";
import "./report.css";

// The user-supplied design stays in the document for SSR, anchors and accessibility.
// Only this checked-in template is HTML; no API or visitor input is interpolated.
const Report = memo(function Report({ locale, signedIn }: { locale: Locale; signedIn: boolean }) {
  const root = useRef<HTMLDivElement>(null);
  const [languageHost, setLanguageHost] = useState<HTMLElement | null>(null);
  const translate = useMemo(() => createReportTranslator(locale), [locale]);
  const html = useMemo(() => translate(markup, true).replace("v0.1.28", `v${metadata.version}`), [translate]);
  // React 19 rewrites innerHTML whenever this object identity changes, which would wipe the animated DOM.
  const content = useMemo(() => ({ __html: html }), [html]);

  const mountedOnce = useRef(false);
  useEffect(() => {
    const element = root.current;
    if (!element) return;
    // Preserve SSR-hydrated DOM on initial mount; recreate imperative descendants on replay or locale change.
    if (mountedOnce.current || element.childNodes.length === 0) {
      element.innerHTML = html;
    }
    mountedOnce.current = true;
    setLanguageHost(element.querySelector<HTMLElement>("[data-landing-language]"));
    return initializeReport(element, translate);
  }, [html, translate]);

  useEffect(() => {
    // Session updates change only the links, preserving the animated document.
    for (const link of root.current?.querySelectorAll<HTMLAnchorElement>("[data-landing-auth]") ?? []) {
      link.href = signedIn ? "/sites" : "/login";
      link.textContent = signedIn
        ? m.report_open_dashboard({}, { locale })
        : link.dataset.landingAuth === "login"
          ? m.report_log_in({}, { locale })
          : m.report_start_free({}, { locale });
    }
  }, [signedIn, locale, html]);

  return <>
    <div className="evumi-report" data-theme="light" lang={locale} ref={root} dangerouslySetInnerHTML={content} />
    {languageHost && createPortal(<LanguageSwitcher />, languageHost)}
  </>;
});

export function LandingPage() {
  const session = authClient.useSession();
  const locale = getLocale();
  const [motionRevision, setMotionRevision] = useState(0);
  useEffect(() => {
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => setMotionRevision(value => value + 1);
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);
  return <Report key={`${locale}:${motionRevision}`} locale={locale} signedIn={Boolean(session.data?.user)} />;
}
