import { Fragment, type ReactNode } from "react";

export type AskBlock =
  | { kind: "paragraph"; text: string }
  | { kind: "heading"; text: string }
  | { kind: "list"; ordered: boolean; items: string[] }
  | { kind: "table"; header: string[]; rows: string[][] };

const cells = (line: string) => line.trim().replace(/^\||\|$/g, "").split("|").map(cell => cell.trim());
const isSeparator = (line: string) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line);

/** The small Markdown subset the assistant uses: paragraphs, headings, lists and tables. Never HTML. */
export function parseAskMarkdown(text: string): AskBlock[] {
  const lines = text.replace(/\r\n?/g, "\n").split("\n"), blocks: AskBlock[] = [];
  for (let i = 0; i < lines.length;) {
    const line = lines[i]!;
    if (!line.trim()) { i++; continue; }
    if (line.includes("|") && i + 1 < lines.length && isSeparator(lines[i + 1]!)) {
      const header = cells(line), rows: string[][] = [];
      i += 2;
      while (i < lines.length && lines[i]!.includes("|") && lines[i]!.trim()) rows.push(cells(lines[i++]!));
      blocks.push({ kind: "table", header, rows });
    } else if (/^#{1,6}\s+/.test(line)) { blocks.push({ kind: "heading", text: line.replace(/^#{1,6}\s+/, "") }); i++; }
    else if (/^\s*([-*]|\d+[.)])\s+/.test(line)) {
      const ordered = /^\s*\d/.test(line), items: string[] = [];
      while (i < lines.length && /^\s*([-*]|\d+[.)])\s+/.test(lines[i]!)) items.push(lines[i++]!.replace(/^\s*([-*]|\d+[.)])\s+/, ""));
      blocks.push({ kind: "list", ordered, items });
    } else {
      const paragraph: string[] = [];
      while (i < lines.length && lines[i]!.trim() && !/^#{1,6}\s+/.test(lines[i]!) && !/^\s*([-*]|\d+[.)])\s+/.test(lines[i]!) && !(lines[i]!.includes("|") && i + 1 < lines.length && isSeparator(lines[i + 1]!))) paragraph.push(lines[i++]!);
      blocks.push({ kind: "paragraph", text: paragraph.join("\n") });
    }
  }
  return blocks;
}

function inline(text: string): ReactNode[] {
  return text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g).filter(Boolean).map((part, index) =>
    part.startsWith("**") && part.endsWith("**") && part.length > 4 ? <strong key={index}>{part.slice(2, -2)}</strong>
      : part.startsWith("`") && part.endsWith("`") && part.length > 2 ? <code key={index} className="rounded-sm bg-muted px-1 py-0.5 text-[0.85em]">{part.slice(1, -1)}</code>
      : <Fragment key={index}>{part}</Fragment>);
}

export function AskMarkdown({ text }: { text: string }) {
  return <div className="space-y-2 break-words text-sm leading-6">
    {parseAskMarkdown(text).map((block, index) => {
      if (block.kind === "heading") return <p key={index} className="font-semibold">{inline(block.text)}</p>;
      if (block.kind === "paragraph") return <p key={index} className="whitespace-pre-wrap">{inline(block.text)}</p>;
      if (block.kind === "list") {
        const Tag = block.ordered ? "ol" : "ul";
        return <Tag key={index} className={`space-y-1 pl-5 ${block.ordered ? "list-decimal" : "list-disc"}`}>{block.items.map((item, i) => <li key={i}>{inline(item)}</li>)}</Tag>;
      }
      return <div key={index} className="max-w-full overflow-x-auto">
        <table className="w-full border-collapse text-xs">
          <thead><tr>{block.header.map((cell, i) => <th key={i} className="border-b border-border px-2 py-1 text-left font-medium text-muted-foreground">{inline(cell)}</th>)}</tr></thead>
          <tbody>{block.rows.map((row, r) => <tr key={r}>{row.map((cell, i) => <td key={i} className="border-b border-border/50 px-2 py-1 align-top tabular-nums">{inline(cell)}</td>)}</tr>)}</tbody>
        </table>
      </div>;
    })}
  </div>;
}
