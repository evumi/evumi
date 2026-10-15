import metadata from "../../../../package.json";

export function VersionFooter() {
  return (
    <footer className="mx-auto flex w-full max-w-6xl flex-wrap items-center justify-center gap-x-3 gap-y-1 px-4 pb-5 pt-2 text-xs text-muted-foreground sm:px-8">
      <a
        className="inline-flex min-h-8 items-center gap-1.5 hover:text-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ring"
        href={`https://github.com/evumi/evumi/releases/tag/v${metadata.version}`}
        target="_blank"
        rel="noopener noreferrer"
        aria-label={`Evumi v${metadata.version} 更新日志`}
      >
        Evumi <span className="tabular-nums">v{metadata.version}</span>
        <span aria-hidden="true">·</span>
        <span>更新日志</span>
      </a>
    </footer>
  );
}
