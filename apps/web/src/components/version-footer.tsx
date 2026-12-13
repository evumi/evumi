import {Link, useLocation} from "@tanstack/react-router";
import * as m from "@evumi/i18n/messages";
import metadata from "../../../../package.json";

export function VersionFooter() {
  const pathname=useLocation({select:location=>location.pathname});
  const docs=pathname.startsWith("/docs");
  if(pathname === "/") return null;
  return (
    <footer className="mx-auto flex w-full max-w-6xl flex-wrap items-center justify-center gap-x-3 gap-y-1 px-4 pb-5 pt-2 text-xs text-muted-foreground sm:px-8">
      <a
        className="inline-flex min-h-8 items-center gap-1.5 hover:text-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ring"
        href={`https://github.com/evumi/evumi/releases/tag/v${metadata.version}`}
        target="_blank"
        rel="noopener noreferrer"
        aria-label={docs?`Evumi v${metadata.version} release notes`:m.evumi_vvalue_release_notes_926a15({p0: metadata.version})}
      >
        Evumi <span className="tabular-nums">v{metadata.version}</span>
        <span aria-hidden="true">·</span>
        <span>{docs?"Release notes":m.release_notes_de6811()}</span>
      </a>
      <Link to="/docs" className="inline-flex min-h-8 items-center hover:text-foreground">{docs ? "Docs" : m.docs_link()}</Link>
    </footer>
  );
}
