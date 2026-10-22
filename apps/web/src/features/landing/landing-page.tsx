import { memo, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useNavigate } from "@tanstack/react-router";
import { authClient } from "@evumi/auth/client";
import { getLocale, type Locale } from "@evumi/i18n";
import { LanguageSwitcher } from "../../components/language-menu";
import { createReportTranslator } from "./report-i18n";
import { initializeReport } from "./report-motion";
import markup from "./report-markup.html?raw";
import metadata from "../../../../../package.json";
import "./report.css";

// The user-supplied design stays in the document for SSR, anchors and accessibility.
// Only this checked-in template is HTML; no API or visitor input is interpolated.
const Report = memo(function Report({ locale }: { locale: Locale }) {
  const root = useRef<HTMLDivElement>(null);
  const [languageHost, setLanguageHost] = useState<HTMLElement | null>(null);
  const translate = useMemo(() => createReportTranslator(locale), [locale]);
  const html = useMemo(() => translate(markup, true).replace("v0.1.28", `v${metadata.version}`), [translate]);
  // React 19 rewrites innerHTML whenever this object identity changes, which would wipe the animated DOM.
  const content = useMemo(() => ({ __html: html }), [html]);

  useEffect(() => {
    const element = root.current;
    if (!element) return;
    // Recreate imperative descendants on effect replay as well as route entry.
    element.innerHTML = html;
    setLanguageHost(element.querySelector<HTMLElement>("[data-landing-language]"));
    return initializeReport(element, translate);
  }, [html, translate]);

  return <>
    <div className="evumi-report" data-theme="light" lang={locale} ref={root} dangerouslySetInnerHTML={content} />
    {languageHost && createPortal(<LanguageSwitcher />, languageHost)}
  </>;
});

export function LandingPage() {
  const session = authClient.useSession();
  const navigate = useNavigate();
  const locale = getLocale();
  const [motionRevision, setMotionRevision] = useState(0);
  useEffect(() => {
    if (session.data?.user) void navigate({ to: "/sites", replace: true });
  }, [session.data?.user, navigate]);
  useEffect(() => {
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => setMotionRevision(value => value + 1);
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);
  return <Report key={`${locale}:${motionRevision}`} locale={locale} />;
}
