import { afterEach, describe, expect, test } from "bun:test";
import { ERROR_EVENT_NAME, ERROR_LIMITS } from "./errors-contract";
import { buildReport, createErrorReporter, fingerprint, normalizeMessage, parseStack, scriptPath, scrubText, stackProperty } from "./error-report";
import { captureErrors, installErrorHandlers, createBrowserErrorReporter } from "./errors";
import type { EventOptions, TrackResult } from "./core";

const env = { documentUrl: "https://shop.example/checkout", ownOrigins: ["https://shop.example"] };
// The same bug as each engine prints it.
const chrome = `TypeError: Cannot read properties of undefined (reading 'price')
    at Object.render [as draw] (https://shop.example/assets/app.3f9a2b1c.js:10:200)
    at async Cart.update (https://shop.example/assets/app.3f9a2b1c.js:20:5)
    at https://shop.example/assets/vendor.js?v=9:1:1
    at new Widget (https://shop.example/assets/app.3f9a2b1c.js:30:7)`;
const firefox = `render/<@https://shop.example/assets/app.3f9a2b1c.js:10:200
async*Cart.update@https://shop.example/assets/app.3f9a2b1c.js:20:5
@https://shop.example/assets/vendor.js?v=9:1:1
Widget@https://shop.example/assets/app.3f9a2b1c.js:30:7`;
const safari = `render@https://shop.example/assets/app.3f9a2b1c.js:10:200
update@https://shop.example/assets/app.3f9a2b1c.js:20:5
https://shop.example/assets/vendor.js:1:1
Widget@https://shop.example/assets/app.3f9a2b1c.js:30:7
forEach@[native code]`;

describe("stack parsing and fingerprints", () => {
  test("Chrome, Firefox and Safari stacks of one bug give the same top frames and fingerprint", () => {
    const frames = [chrome, firefox, safari].map(stack => parseStack(stack, env));
    for (const list of frames) expect(list[0]).toMatchObject({ path: "/assets/app.[hash].js", line: 10, col: 200, origin: "own" });
    const tops = frames.map(list => list.slice(0, 2).map(f => `${f.path}:${f.line}:${f.col}`));
    expect(tops[1]).toEqual(tops[0]!);
    expect(tops[2]).toEqual(tops[0]!);
    // "render [as draw]", "render/<" and "render" are one function; Safari lacks the "Cart." qualifier only.
    expect(frames.map(list => list[0]!.fn)).toEqual(["render", "render", "render"]);
    const prints = [chrome, firefox, safari].map(stack => buildReport({ name: "TypeError", message: "Cannot read properties of undefined (reading 'price')", stack }, env).fingerprint);
    expect(prints[1]).toBe(prints[0]!);
    expect(prints[2]).toBe(prints[0]!);
    expect(prints[0]).toMatch(/^[0-9a-f]{16}$/);
  });

  test("the message is normalized: ids, numbers and quoted values do not split an issue; the bug's position and type do", () => {
    const frames = parseStack(chrome, env);
    const a = fingerprint("TypeError", "Cannot read properties of undefined (reading 'price') for order 1234567", frames);
    const b = fingerprint("TypeError", "Cannot read properties of undefined (reading 'total') for order 99", frames);
    expect(b).toBe(a);
    expect(fingerprint("RangeError", "Cannot read properties of undefined (reading 'price') for order 1", frames)).not.toBe(a);
    expect(fingerprint("TypeError", "Cannot read properties of undefined (reading 'price') for order 1", parseStack(chrome.replace(":10:200", ":11:200"), env))).not.toBe(a);
    expect(fingerprint("TypeError", "x is not a function", frames)).not.toBe(a);
    expect(normalizeMessage("Failed to load https://a.test/x?token=abc 404 'id-5'")).toBe("failed to load url n s");
  });

  test("a deploy that only changes the build hash keeps the fingerprint", () => {
    const next = chrome.replaceAll("3f9a2b1c", "77aa00bb");
    const first = buildReport({ name: "TypeError", message: "boom", stack: chrome }, env), second = buildReport({ name: "TypeError", message: "boom", stack: next }, env);
    expect(second.fingerprint).toBe(first.fingerprint);
    expect(parseStack("at f (https://shop.example/assets/index-DX3kLm_p.js:1:2)", env)[0]!.path).toBe("/assets/index.[hash].js");
  });

  test("only the top three frames matter", () => {
    const base = parseStack(chrome, env);
    const deeper = [...base.slice(0, 3), { ...base[3]!, line: 999 }];
    expect(fingerprint("TypeError", "boom", deeper)).toBe(fingerprint("TypeError", "boom", base));
  });

  test("frames are classified: own, third-party, inline, extension; extension frames are dropped", () => {
    const stack = `Error: x
    at a (https://cdn.other.test/lib.js:1:1)
    at b (https://shop.example/checkout:5:5)
    at c (chrome-extension://abcdef/content.js:1:1)`;
    expect(parseStack(stack, env).map(f => f.origin)).toEqual(["third-party", "inline", "extension"]);
    expect(buildReport({ message: "x", stack }, env)).toMatchObject({ origin: "third-party", noise: false });
    expect(buildReport({ message: "x", stack }, env).frames.map(f => f.fn)).toEqual(["a", "b"]);
    const injected = buildReport({ message: "x", stack: "Error: x\n    at c (moz-extension://abc/inject.js:1:1)\n    at d (https://shop.example/a.js:1:1)" }, env);
    expect(injected).toMatchObject({ origin: "extension", noise: true, fingerprint: "0000000000000000" });
    expect(buildReport({ message: "x", stack: "at a (https://static.example/a.js:1:1)" }, { ...env, ownOrigins: [...env.ownOrigins, "https://static.example"] }).origin).toBe("own");
  });

  test("cross-origin Script error. and ResizeObserver notices are noise, not issues", () => {
    expect(buildReport({ message: "Script error.", source: "", line: 0, col: 0 }, env)).toMatchObject({ noise: true, origin: "opaque" });
    expect(buildReport({ message: "ResizeObserver loop completed with undelivered notifications.", stack: "at f (https://shop.example/a.js:1:1)" }, env)).toMatchObject({ noise: true, origin: "opaque" });
    // A real error with the same words but a position is the site's.
    expect(buildReport({ message: "Script error.", source: "https://shop.example/a.js", line: 3, col: 4 }, env).noise).toBe(false);
  });

  test("an error without a stack falls back to the source position of the global handler", () => {
    const report = buildReport({ name: "Error", message: "boom", source: "https://shop.example/a.js?x=1#y", line: 7, col: 9 }, env);
    expect(report.frames).toEqual([{ fn: "", path: "/a.js", line: 7, col: 9, origin: "own" }]);
    expect(buildReport({ message: "thrown string" }, env).origin).toBe("unknown");
  });

  test("Hermes (React Native) frames parse", () => {
    const frames = parseStack("Error: x\n    at onPress (address at index.android.bundle:1:2345)\n    at anonymous (native)\n    at fn (http://localhost:8081/index.bundle?platform=ios:10:5)");
    expect(frames[0]).toMatchObject({ fn: "onPress", path: "index.android.bundle", line: 1, col: 2345, origin: "own" });
  });
});

describe("scrubbing", () => {
  test("removes queries, fragments, emails, tokens, secrets and long numbers from free text", () => {
    const text = scrubText("GET https://api.shop.example/v1/cart?email=a@b.co&token=abc#frag failed for jane.doe@example.com card 4111111111111111 Authorization: Bearer abcdefghijklmnop jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk id 550e8400-e29b-41d4-a716-446655440000 key=sk_live_1234567890abcdef password: hunter2 xAbC3dEfGhIjKlMnOpQrStUvWx");
    expect(text).toContain("https://api.shop.example/v1/cart failed");
    for (const leaked of ["a@b.co", "jane.doe", "token=abc", "frag", "4111111111111111", "abcdefghijklmnop", "eyJhbGci", "550e8400", "sk_live", "hunter2", "xAbC3dEf"]) expect(text).not.toContain(leaked);
    expect(text).toContain("[email]");
  });

  test("the event carries only bounded, scrubbed fields", () => {
    const sent: { name: string; options: EventOptions }[] = [];
    const reporter = createErrorReporter(async (name, options) => { sent.push({ name, options }); return { status: "sent" }; }, { release: "2.3.1" }, () => env);
    void reporter.capture(Object.assign(new Error(`Failed https://x.test/p?email=a@b.co ${"y".repeat(2000)}`), { name: "ApiError", stack: chrome }), { props: { area: "checkout", contact: "me@example.com" } });
    expect(sent).toHaveLength(1);
    const { name, options } = sent[0]!, props = options.props!;
    expect(name).toBe(ERROR_EVENT_NAME);
    expect(options.interactive).toBe(false);
    expect(props.type).toBe("ApiError");
    expect(String(props.message).length).toBeLessThanOrEqual(ERROR_LIMITS.messageChars);
    expect(String(props.message)).not.toContain("a@b.co");
    expect(props.contact).toBe("[email]");
    expect(props.release).toBe("2.3.1");
    expect(props.origin).toBe("own");
    expect(props.source).toBe("manual");
    expect(String(props.stack).split("\n")).toHaveLength(4);
    expect(String(props.stack).split("\n")[0]).toBe("render /assets/app.[hash].js:10:200");
    // Inside the collector's custom property limits: 30 properties, 300-byte keys, 2000-byte values.
    expect(Object.keys(props).length).toBeLessThanOrEqual(30);
    for (const [key, value] of Object.entries(props)) { expect(Buffer.byteLength(key)).toBeLessThanOrEqual(300); expect(Buffer.byteLength(String(value))).toBeLessThanOrEqual(2000); }
  });

  test("the stack property respects its byte budget with multi-byte paths", () => {
    const frames = parseStack(Array.from({ length: 10 }, (_, i) => `at ${"漢".repeat(20)} (https://shop.example/${"字".repeat(40)}${i}.js:1:1)`).join("\n"), env);
    expect(Buffer.byteLength(stackProperty(frames))).toBeLessThanOrEqual(ERROR_LIMITS.stackBytes);
  });

  test("scrubs IPv4, IPv6, separated phone/card numbers, local usernames and data: payloads in text and stack paths", () => {
    const text = scrubText("peer 203.0.113.42 and 2001:db8::1 and ::ffff:192.0.2.128 card 4111-1111-1111-1111 alt 4111 1111 1111 1111 phone +1 (415) 555-0199 or 415-555-0199 or +44 20 7946 0958 date 2026-03-01");
    for (const leaked of ["203.0.113.42", "2001:db8::1", "192.0.2.128", "4111-1111-1111-1111", "4111 1111 1111 1111", "415", "555-0199", "7946"]) {
      expect(text).not.toContain(leaked);
    }
    expect(text).toContain("[ip]");
    expect(text).toContain("[num]");
    // Keep ISO dates intact.
    expect(text).toContain("2026-03-01");

    expect(scriptPath("file:///Users/alice/projects/app/index.js")).toBe("/Users/[user]/projects/app/index.js");
    expect(scriptPath("file:///home/bob/app/main.js")).toBe("/home/[user]/app/main.js");
    expect(scriptPath("file:///C:/Users/charlie/Desktop/app.js")).toBe("/C:/Users/[user]/Desktop/app.js");
    expect(scriptPath("data:text/javascript;base64,Y29uc29sZS5sb2coInNlY3JldCIp")).toBe("[data]");
    expect(scriptPath("https://shop.example/u/alice@corp.test/app.js")).toBe("/u/[email]/app.js");
    expect(stackProperty([{ fn: "run", path: "/Users/alice/app.js", line: 1, col: 2, origin: "own" }])).toBe("run /Users/[user]/app.js:1:2");
  });

  test("preserves legitimate web paths, CDN package@version paths, non-URI data: tokens, :line:col, and standard release IDs", () => {
    // Anchored, case-sensitive home scrubbing preserves web routes and :line:col suffixes.
    expect(scrubText("/src/pages/home/index.js:42:5")).toBe("/src/pages/home/index.js:42:5");
    expect(scrubText("/api/users/settings")).toBe("/api/users/settings");
    expect(scrubText("/users/settings")).toBe("/users/settings");
    expect(scrubText("https://shop.example/home/index.js:10:2")).toBe("https://shop.example/home/index.js:10:2");
    expect(scrubText("/Users/alice:42:5")).toBe("/Users/[user]:42:5");
    expect(scrubText("C:\\Users\\charlie:12:3")).toBe("C:\\Users\\[user]:12:3");
    expect(scrubText("fn@/home/bob/app.js:8:1")).toBe("fn@/home/[user]/app.js:8:1");
    expect(scrubText("file:///Users/alice/app.js:9:4")).toBe("file:///Users/[user]/app.js:9:4");

    // DATA_URL requires RFC 2397 comma syntax; JS object/error payloads stay intact while real data URIs scrub.
    expect(scrubText("Failed: {data:null}, {data:undefined}, data:123, data:error, {data:null,status:500}"))
      .toBe("Failed: {data:null}, {data:undefined}, data:123, data:error, {data:null,status:500}");
    expect(scrubText("inline data:text/html,<h1>secret</h1> and data:image/png;base64,iVBORw0KGgo= and data:,hello"))
      .toBe("inline [data] and [data] and [data]");

    // EMAIL requires an alphabetic TLD so CDN package@version paths survive while real emails still scrub.
    expect(scriptPath("https://cdn.jsdelivr.net/npm/react@18.2.0/index.js")).toBe("/npm/react@18.2.0/index.js");
    expect(scrubText("/npm/react@18.2.0/index.js and contact alice@corp.test")).toBe("/npm/react@18.2.0/index.js and contact [email]");

    // Release identifiers (package@version, git SHA, 4-part version, date build) are never mangled by PII regexes.
    for (const release of ["app@1.4.2", "@scope/web@2.1.0+build.45", "a1b2c3d4e5f60718293a4b5c6d7e8f90", "1.2.3.4", "20261211"]) {
      const sent: EventOptions[] = [];
      const reporter = createErrorReporter(async (_n, opts) => { sent.push(opts); return { status: "sent" }; }, { release }, () => env);
      void reporter.capture(new Error("boom"));
      expect(sent[0]!.props!.release, release).toBe(release);
    }
  });
});

describe("limits", () => {
  const make = (options = {}, clock = { at: 0 }) => {
    const sent: EventOptions[] = [];
    const reporter = createErrorReporter(async (_name, event) => { sent.push(event); return { status: "sent" } as TrackResult; }, { now: () => clock.at, ...options }, () => env);
    return { sent, reporter, clock };
  };
  const error = (message: string, line = 1) => ({ name: "Error", message, stack: `at f (https://shop.example/a.js:${line}:1)` });

  test("the same fingerprint is sent once per dedupe interval", async () => {
    const { sent, reporter, clock } = make();
    for (let i = 0; i < 5; i++) await reporter.capture(Object.assign(new Error(`bad ${i}`), error("bad " + i)));
    expect(sent).toHaveLength(1);
    clock.at = 61_000;
    await reporter.capture(error("bad 9"));
    expect(sent).toHaveLength(2);
    const every = make({ dedupeWindowMs: 0 });
    for (let i = 0; i < 3; i++) await every.reporter.capture(error("same"));
    expect(every.sent).toHaveLength(3);
  });

  test("a page load sends at most maxPerPage errors; noise does not use the budget and is sent once per class", async () => {
    const { sent, reporter } = make({ maxPerPage: 3 });
    for (let i = 0; i < 20; i++) await reporter.capture(error("unique " + "x".repeat(i) + "y", i + 1));
    expect(sent).toHaveLength(3);
    const noisy = make({ maxPerPage: 1 });
    await noisy.reporter.captureRaw({ message: "Script error." });
    await noisy.reporter.captureRaw({ message: "Script error." });
    await noisy.reporter.captureRaw({ message: "x", stack: "at c (chrome-extension://abc/x.js:1:1)" });
    await noisy.reporter.capture(error("real"));
    expect(noisy.sent.map(e => [e.props!.origin, e.props!.fingerprint, e.props!.message])).toEqual([
      ["opaque", "0000000000000000", undefined], ["extension", "0000000000000000", undefined], ["own", expect.any(String), "real"],
    ]);
  });

  test("sampling, ignore rules and the consent switch drop errors", async () => {
    let value = 0.9;
    const sampled = make({ sampleRate: 0.5, random: () => value });
    await sampled.reporter.capture(error("a"));
    value = 0.1;
    await sampled.reporter.capture(error("b"));
    expect(sampled.sent).toHaveLength(1);
    const ignoring = make({ ignoreErrors: ["network", /^chunk \d+ failed/i] });
    for (const message of ["network down", "Chunk 12 failed", "real"]) await ignoring.reporter.capture(error(message));
    expect(ignoring.sent).toHaveLength(1);
    let consent = false;
    const gated = make({ enabled: () => consent });
    expect((await gated.reporter.capture(error("a"))).status).toBe("skipped");
    consent = true;
    await gated.reporter.capture(error("a"));
    expect(gated.sent).toHaveLength(1);
    expect(make({ enabled: false }).reporter.capture(error("a"))).resolves.toEqual({ status: "skipped" });
  });

  test("capture never throws, whatever is thrown", async () => {
    const { sent, reporter } = make({ dedupeWindowMs: 0 });
    const cyclic: Record<string, unknown> = {}; cyclic.self = cyclic;
    for (const value of [undefined, null, 42, "text", cyclic, { message: "m" }, Symbol("s"), Object.create(null)]) await reporter.capture(value);
    expect(sent.length).toBeGreaterThan(0);
    const broken = createErrorReporter(() => { throw new Error("transport"); }, {}, () => env);
    expect((await broken.capture(new Error("x"))).status).toBe("error");
  });
});

describe("window handlers", () => {
  const listeners: Record<string, ((event: unknown) => void)[]> = {};
  const fake = {
    location: new URL("https://shop.example/checkout?coupon=SECRET"),
    addEventListener: (type: string, fn: (event: unknown) => void) => { (listeners[type] ??= []).push(fn); },
    removeEventListener: (type: string, fn: (event: unknown) => void) => { listeners[type] = (listeners[type] ?? []).filter(l => l !== fn); },
  };
  const g = globalThis as Record<string, unknown>;
  const saved = { window: g.window, location: g.location };
  afterEach(() => { for (const key of Object.keys(listeners)) delete listeners[key]; delete (fake as Record<symbol, unknown>)[Symbol.for("evumi.errors.handlers.v1")]; g.window = saved.window; g.location = saved.location; });
  const setup = (options = {}) => {
    g.window = fake; g.location = fake.location;
    const sent: EventOptions[] = [];
    const tracker = { track: async (_name: string, event?: EventOptions) => { sent.push(event!); return { status: "sent" } as TrackResult; } };
    return { sent, stop: captureErrors(tracker, { dedupeWindowMs: 0, ...options }) };
  };
  const fire = (type: string, event: unknown) => { for (const listener of [...(listeners[type] ?? [])]) listener(event); };

  test("uncaught errors and unhandled rejections are reported; stop uninstalls", () => {
    const { sent, stop } = setup({ release: "1.0.0" });
    fire("error", { message: "Uncaught TypeError: x is not a function", filename: "https://shop.example/assets/app.js?v=1", lineno: 4, colno: 9, error: Object.assign(new TypeError("x is not a function"), { stack: "TypeError: x\n    at go (https://shop.example/assets/app.js:4:9)" }) });
    fire("unhandledrejection", { reason: Object.assign(new RangeError("bad range"), { stack: undefined }) });
    fire("unhandledrejection", { reason: "plain string" });
    fire("unhandledrejection", { reason: { code: 7 } });
    expect(sent.map(e => [e.props!.type, e.props!.source, e.props!.origin])).toEqual([
      ["TypeError", "window", "own"], ["RangeError", "promise", "unknown"], ["UnhandledRejection", "promise", "unknown"], ["UnhandledRejection", "promise", "unknown"],
    ]);
    expect(sent[0]!.props!.release).toBe("1.0.0");
    expect(sent[3]!.props!.message).toBe('{"code":7}');
    expect(JSON.stringify(sent)).not.toContain("SECRET");
    stop();
    expect(listeners.error ?? []).toHaveLength(0);
    expect(listeners.unhandledrejection ?? []).toHaveLength(0);
    fire("error", { message: "late" });
    expect(sent).toHaveLength(4);
  });

  test("installing twice replaces the first handlers instead of reporting every error twice", () => {
    g.window = fake; g.location = fake.location;
    const sent: string[] = [];
    const tracker = { track: async (name: string) => { sent.push(name); return { status: "sent" } as TrackResult; } };
    const first = captureErrors(tracker), second = captureErrors(tracker);
    expect(listeners.error).toHaveLength(1);
    fire("error", { message: "once", error: new Error("once") });
    expect(sent).toHaveLength(1);
    first(); // an outdated uninstall must not remove the newer handlers
    expect(listeners.error).toHaveLength(1);
    second();
    expect(listeners.error).toHaveLength(0);
  });

  test("a cross-origin Script error. reaches the bucket, not the issue list", () => {
    const { sent } = setup();
    fire("error", { message: "Script error.", filename: "", lineno: 0, colno: 0, error: null });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.props).toEqual({ fingerprint: "0000000000000000", origin: "opaque", source: "window" });
  });

  test("handlers are a no-op without a window", () => {
    delete g.window;
    expect(installErrorHandlers(createBrowserErrorReporter({ track: async () => ({ status: "skipped" }) }))).toBeInstanceOf(Function);
  });

  test("throwing getters, null-prototype rejections, async send() rejections and re-entrancy never throw or loop", async () => {
    g.window = fake; g.location = fake.location;
    let calls = 0;
    const tracker = {
      track: async () => {
        calls++;
        // Re-entrancy: triggering another window error synchronously inside track() must be ignored.
        if (calls === 1) fire("error", { message: "recursive", error: new Error("recursive") });
        // Async rejection from track() must be caught and never bubble as an unhandled rejection.
        throw new Error("transport failed asynchronously");
      },
    };
    const reporter = createBrowserErrorReporter(tracker, { dedupeWindowMs: 0, maxPerPage: 10 });
    const stop = installErrorHandlers(reporter);
    try {
      const throwingError = Object.defineProperties({}, {
        name: { get() { throw new Error("bad name"); } },
        message: { get() { throw new Error("bad message"); } },
        stack: { get() { throw new Error("bad stack"); } },
      });
      expect(() => fire("error", { message: "", error: throwingError })).not.toThrow();

      // Null-prototype rejection reason (String(Object.create(null)) throws TypeError).
      const nullProto = Object.create(null);
      nullProto.self = nullProto; // circular so JSON.stringify also throws
      expect(() => fire("unhandledrejection", { reason: nullProto })).not.toThrow();

      // Proxy rejection with throwing getters.
      const hostileReason = new Proxy({}, {
        get() { throw new Error("hostile getter"); },
      });
      expect(() => fire("unhandledrejection", { reason: hostileReason })).not.toThrow();

      // capture() directly also catches async send() rejection instead of rejecting.
      const direct = await reporter.capture(new Error("direct"));
      expect(direct.status).toBe("error");
      // Re-entrant call during call #1 was suppressed, so 4 external captures => 4 calls, never 5+.
      expect(calls).toBe(4);
    } finally {
      stop();
    }
  });
});
