import { expect, test } from "bun:test";
import { ERROR_LIMITS, sanitizeErrorProps } from "./errors";

test("sanitizeErrorProps preserves legitimate paths, non-URI data: literals, CDN versions, and standard releases while scrubbing PII", () => {
  for (const release of [
    "app@1.4.2",
    "a1b2c3d4e5f60718293a4b5c6d7e8f90",
    "1.2.3.4",
    "20261211",
    "v1.0.0-rc.1",
  ]) {
    const out = sanitizeErrorProps({
      fingerprint: "0123456789abcdef",
      origin: "own",
      source: "window",
      release,
    });
    expect(out.release, release).toBe(release);
  }

  const out = sanitizeErrorProps({
    fingerprint: "0123456789abcdef",
    origin: "own",
    source: "window",
    type: "TypeError",
    message: "Bad {data:null,status:500} data:undefined data:123 and data:text/html,secret for alice@corp.test",
    stack: [
      "render /src/pages/home/index.js:42:5",
      "load /api/users/settings:10:2",
      "cdn /npm/react@18.2.0/index.js:1:1",
      "local file:///Users/alice/app.js:9:4",
      "win C:\\Users\\bob:7:2",
    ].join("\n"),
    release: `  app@1.4.2\n\t${"x".repeat(200)}  `,
  });

  expect(out.message).toBe("Bad {data:null,status:500} data:undefined data:123 and [data] for [email]");
  expect(out.stack).toBe([
    "render /src/pages/home/index.js:42:5",
    "load /api/users/settings:10:2",
    "cdn /npm/react@18.2.0/index.js:1:1",
    "local file:///Users/[user]/app.js:9:4",
    "win C:\\Users\\[user]:7:2",
  ].join("\n"));
  expect(out.release!.length).toBeLessThanOrEqual(ERROR_LIMITS.releaseChars);
  expect(out.release!.startsWith("app@1.4.2 ")).toBe(true);
  expect(out.release).not.toMatch(/[\n\t]/);
});
