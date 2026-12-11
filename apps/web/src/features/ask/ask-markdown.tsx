import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";

/** Allows only http(s) URLs in Markdown links; blocks javascript:, data:, and arbitrary schemes. */
export function safeAskHref(url: string | undefined): string {
  if (!url) return "";
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.href : "";
  } catch {
    return "";
  }
}

const components: Components = {
  h1: ({ children }) => <p className="font-semibold">{children}</p>,
  h2: ({ children }) => <p className="font-semibold">{children}</p>,
  h3: ({ children }) => <p className="font-semibold">{children}</p>,
  h4: ({ children }) => <p className="font-semibold">{children}</p>,
  h5: ({ children }) => <p className="font-semibold">{children}</p>,
  h6: ({ children }) => <p className="font-semibold">{children}</p>,
  p: ({ children }) => <p className="whitespace-pre-wrap">{children}</p>,
  ul: ({ children }) => <ul className="list-disc space-y-1 pl-5">{children}</ul>,
  ol: ({ children }) => <ol className="list-decimal space-y-1 pl-5">{children}</ol>,
  li: ({ children }) => <li>{children}</li>,
  blockquote: ({ children }) => <blockquote className="border-l-2 border-border pl-3 text-muted-foreground">{children}</blockquote>,
  a: ({ href, children }) => {
    const safe = safeAskHref(href);
    if (!safe) return <span>{children}</span>;
    return (
      <a href={safe} target="_blank" rel="noopener noreferrer" className="text-primary underline underline-offset-2">
        {children}
      </a>
    );
  },
  // Never emit <img>: prevents prompt-injected Markdown images from firing external URL requests.
  img: ({ alt }) => (alt ? <span>{alt}</span> : null),
  pre: ({ children }) => (
    <pre className="max-w-full overflow-x-auto rounded-md bg-muted p-2.5 text-xs leading-5">{children}</pre>
  ),
  code: ({ className, children }) => {
    const isBlock = Boolean(className);
    if (isBlock) return <code className="font-mono text-xs">{children}</code>;
    return <code className="rounded-sm bg-muted px-1 py-0.5 font-mono text-[0.85em]">{children}</code>;
  },
  table: ({ children }) => (
    <div className="max-w-full overflow-x-auto">
      <table className="w-full border-collapse text-xs">{children}</table>
    </div>
  ),
  thead: ({ children }) => <thead>{children}</thead>,
  tbody: ({ children }) => <tbody>{children}</tbody>,
  tr: ({ children }) => <tr>{children}</tr>,
  th: ({ children }) => (
    <th scope="col" className="border-b border-border px-2 py-1 text-left font-medium text-muted-foreground">
      {children}
    </th>
  ),
  td: ({ children }) => <td className="border-b border-border/50 px-2 py-1 align-top tabular-nums">{children}</td>,
  hr: () => <hr className="border-border" />,
};

export function AskMarkdown({ text }: { text: string }) {
  return (
    <div className="space-y-2 break-words text-sm leading-6">
      <Markdown
        remarkPlugins={[remarkGfm]}
        skipHtml
        urlTransform={(url, key) => (key === "href" ? safeAskHref(url) : "")}
        components={components}
      >
        {text}
      </Markdown>
    </div>
  );
}
