import { Component, useEffect, useMemo, useState, type ReactNode } from "react";
import type { FileContents, FileDiffOptions, FileOptions, HighlighterTypes } from "@pierre/diffs/react";

type DiffsReactModule = typeof import("@pierre/diffs/react");
type ReadyDiffs = {
  react: DiffsReactModule;
  highlighter: HighlighterTypes;
};

const CODE_UNSAFE_CSS = `
  :host {
    --diffs-font-family: ui-monospace, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace;
    --diffs-font-size: 12px;
    --diffs-line-height: 1.65;
    --diffs-gap-block: 0px;
    --diffs-min-number-column-width-default: 3ch;
  }
  [data-diffs] {
    border-radius: 6px;
  }
`;

const PRELOAD_THEMES = ["pierre-light", "pierre-dark"] as const;
const PRELOAD_LANGS = ["javascript", "json"] as const;

function useResolvedColorScheme(): "light" | "dark" {
  const [scheme, setScheme] = useState<"light" | "dark">(() =>
    typeof document !== "undefined" && document.documentElement.classList.contains("dark") ? "dark" : "light",
  );

  useEffect(() => {
    const sync = () => setScheme(document.documentElement.classList.contains("dark") ? "dark" : "light");
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    window.addEventListener("evumi-theme-change", sync);
    return () => {
      observer.disconnect();
      window.removeEventListener("evumi-theme-change", sync);
    };
  }, []);

  return scheme;
}

let cachedReady: ReadyDiffs | null = null;
let loadPromise: Promise<ReadyDiffs | null> | null = null;

async function loadAndPreloadDiffs(): Promise<ReadyDiffs | null> {
  try {
    const [react, core] = await Promise.all([
      import("@pierre/diffs/react"),
      import("@pierre/diffs"),
    ]);

    const candidates: HighlighterTypes[] = core.canUseWASM()
      ? ["highlights", "shiki-js"]
      : ["shiki-js"];

    for (const candidate of candidates) {
      try {
        await core.getSharedHighlighter({
          themes: [...PRELOAD_THEMES],
          langs: [...PRELOAD_LANGS],
          preferredHighlighter: candidate,
        });
        return { react, highlighter: candidate };
      } catch {
        await core.disposeHighlighter().catch(() => {});
      }
    }
    return null;
  } catch {
    return null;
  }
}

function useReadyDiffs(): ReadyDiffs | null {
  const [ready, setReady] = useState<ReadyDiffs | null>(() => (typeof window === "undefined" ? null : cachedReady));

  useEffect(() => {
    if (cachedReady) {
      setReady(cachedReady);
      return;
    }
    let alive = true;
    loadPromise ??= loadAndPreloadDiffs().then((result) => {
      if (result) cachedReady = result;
      else loadPromise = null;
      return result;
    });
    void loadPromise.then((result) => {
      if (alive && result) setReady(result);
    });
    return () => { alive = false; };
  }, []);

  return ready;
}

export class ViewerBoundary extends Component<
  { resetKey: string; fallback: ReactNode; children: ReactNode },
  { failed: boolean }
> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override componentDidUpdate(prevProps: { resetKey: string; fallback: ReactNode; children: ReactNode }) {
    if (this.state.failed && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ failed: false });
    }
  }
  override render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

function PlainCodeFallback({ contents }: { contents: string }) {
  return (
    <pre className="overflow-x-auto rounded-md bg-muted-surface p-4 font-mono text-xs leading-6 text-foreground">
      <code>{contents}</code>
    </pre>
  );
}

/**
 * Syntax-highlighted code/payload surface rendered by `@pierre/diffs` `<File>`
 * using `@pierre/highlights` (WASM) when available, with preloaded fallback to
 * `shiki-js` and plain `<pre>` when WASM/CSP/chunks are unavailable.
 */
export function ErrorCodeViewer({
  name,
  contents,
  lang,
  wrap = true,
  showLineNumbers = true,
  className = "",
}: {
  name: string;
  contents: string;
  lang?: FileContents["lang"];
  wrap?: boolean;
  showLineNumbers?: boolean;
  className?: string;
}) {
  const ready = useReadyDiffs();
  const themeType = useResolvedColorScheme();
  const trimmed = useMemo(() => contents.replace(/\n$/, ""), [contents]);
  const file = useMemo<FileContents>(() => ({ name, contents: trimmed, lang }), [name, trimmed, lang]);
  const options = useMemo<FileOptions<undefined, undefined>>(
    () => ({
      theme: { light: "pierre-light", dark: "pierre-dark" },
      themeType,
      preferredHighlighter: ready?.highlighter ?? "highlights",
      overflow: wrap ? "wrap" : "scroll",
      disableLineNumbers: !showLineNumbers,
      disableFileHeader: true,
      disableErrorHandling: true,
      unsafeCSS: CODE_UNSAFE_CSS,
    }),
    [themeType, ready?.highlighter, wrap, showLineNumbers],
  );

  const fallback = <PlainCodeFallback contents={trimmed} />;
  if (!ready) return <div className={className}>{fallback}</div>;

  const PierreFile = ready.react.File;
  return (
    <div className={`min-w-0 overflow-hidden rounded-md border border-border ${className}`}>
      <ViewerBoundary resetKey={`${name}\0${lang ?? ""}\0${trimmed}`} fallback={fallback}>
        <PierreFile file={file} options={options} disableWorkerPool />
      </ViewerBoundary>
    </div>
  );
}

/**
 * Side-by-side or unified occurrence diff surface rendered by `@pierre/diffs`
 * `<MultiFileDiff>` using `@pierre/highlights` (WASM) when available, with
 * preloaded fallback to `shiki-js` and side-by-side plain `<pre>`.
 */
export function ErrorDiffViewer({
  oldFile,
  newFile,
  diffStyle = "unified",
  wrap = true,
  className = "",
}: {
  oldFile: FileContents;
  newFile: FileContents;
  diffStyle?: "unified" | "split";
  wrap?: boolean;
  className?: string;
}) {
  const ready = useReadyDiffs();
  const themeType = useResolvedColorScheme();
  const options = useMemo<FileDiffOptions<undefined, undefined>>(
    () => ({
      theme: { light: "pierre-light", dark: "pierre-dark" },
      themeType,
      preferredHighlighter: ready?.highlighter ?? "highlights",
      diffStyle,
      diffIndicators: "bars",
      lineDiffType: "word-alt",
      expandUnchanged: true,
      overflow: wrap ? "wrap" : "scroll",
      disableFileHeader: true,
      disableErrorHandling: true,
      unsafeCSS: CODE_UNSAFE_CSS,
    }),
    [themeType, ready?.highlighter, diffStyle, wrap],
  );

  const fallback = (
    <div className="grid gap-3 sm:grid-cols-2">
      <PlainCodeFallback contents={oldFile.contents} />
      <PlainCodeFallback contents={newFile.contents} />
    </div>
  );
  if (!ready) return <div className={className}>{fallback}</div>;

  const PierreMultiFileDiff = ready.react.MultiFileDiff;
  return (
    <div className={`min-w-0 overflow-hidden rounded-md border border-border ${className}`}>
      <ViewerBoundary
        resetKey={`${oldFile.name}\0${oldFile.contents}\0${newFile.name}\0${newFile.contents}\0${diffStyle}`}
        fallback={fallback}
      >
        <PierreMultiFileDiff oldFile={oldFile} newFile={newFile} options={options} disableWorkerPool />
      </ViewerBoundary>
    </div>
  );
}
