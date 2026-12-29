import { describe, expect, test } from "bun:test";
import { runInNewContext } from "node:vm";
import {
  createDebouncedUrlSearchController,
  resolveScopedState,
  updateScopedState,
  type TimerAdapter,
} from "./use-debounced-value";
import { isShareEmbedLocation, PRE_PAINT_THEME_SCRIPT } from "./pre-paint-theme";
import { validateSiteSearch } from "./site-search";
import { settingSections } from "./site-routes";
import { displayName, storedValue } from "../features/reports/report-rows";
import { resolveTeamRoute } from "../features/boards/team-route";

function fakeTimers() {
  let nextId = 1;
  let now = 0;
  const scheduled = new Map<number, { at: number; fn: () => void }>();
  const timers: TimerAdapter = {
    setTimeout(fn, ms) {
      const id = nextId++;
      scheduled.set(id, { at: now + ms, fn });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeout(id) {
      scheduled.delete(id as unknown as number);
    },
  };
  function advance(ms: number) {
    const end = now + ms;
    while (true) {
      const next = [...scheduled.entries()]
        .filter(([, entry]) => entry.at <= end)
        .sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) {
        now = end;
        return;
      }
      scheduled.delete(next[0]);
      now = next[1].at;
      next[1].fn();
    }
  }
  return { timers, advance, pendingCount: () => scheduled.size };
}

describe("debounced URL search controller (TeamNotifications)", () => {
  test("external Back/Forward URL changes never commit stale text and cancel pending debounce timers", () => {
    const ft = fakeTimers();
    const commits: string[] = [];
    const ctrl = createDebouncedUrlSearchController("foo", (v) => commits.push(v), 200, ft.timers);
    let draft = "foo";

    // Idle external Back navigation: ?search=foo -> ?search=bar
    draft = ctrl.syncExternal("bar", draft);
    expect(draft).toBe("bar");
    ft.advance(500);
    expect(commits).toEqual([]);

    // User starts typing "barz", then hits browser Back to ?search=baz before debounce fires
    draft = ctrl.setDraft("barz");
    expect(draft).toBe("barz");
    expect(ft.pendingCount()).toBe(1);
    draft = ctrl.syncExternal("baz", draft);
    expect(draft).toBe("baz");
    expect(ft.pendingCount()).toBe(0);
    ft.advance(500);
    expect(commits).toEqual([]);
  });

  test("fast typing is never dropped when an earlier debounced URL commit acknowledges asynchronously", () => {
    const ft = fakeTimers();
    const commits: string[] = [];
    const ctrl = createDebouncedUrlSearchController("", (v) => commits.push(v), 200, ft.timers);
    let draft = "";

    // User types "a", pauses 200ms -> commits "a" (URL update is async)
    draft = ctrl.setDraft("a");
    ft.advance(200);
    expect(commits).toEqual(["a"]);

    // Before URL acknowledges "a", user keeps typing "ab"
    draft = ctrl.setDraft("ab");
    expect(draft).toBe("ab");

    // Async acknowledgement arrives for "a" -> must NOT revert draft back to "a"!
    draft = ctrl.syncExternal("a", draft);
    expect(draft).toBe("ab");

    // 200ms later, "ab" commits cleanly
    ft.advance(200);
    expect(commits).toEqual(["a", "ab"]);
    draft = ctrl.syncExternal("ab", draft);
    expect(draft).toBe("ab");

    // Clearing to empty string commits immediately; subsequent Back to "ab" restores cleanly
    draft = ctrl.setDraft("");
    expect(commits).toEqual(["a", "ab", ""]);
    draft = ctrl.syncExternal("", draft);
    expect(draft).toBe("");
    draft = ctrl.syncExternal("ab", draft);
    expect(draft).toBe("ab");
    ft.advance(500);
    expect(commits).toEqual(["a", "ab", ""]);
  });

  test("Back to another tab with the same search drops unsent text; a tab click keeps newly typed text", () => {
    const ft = fakeTimers();
    const commits: string[] = [];
    const ctrl = createDebouncedUrlSearchController("", (v) => commits.push(v), 200, ft.timers);
    ctrl.setDraft("typed for rules");
    expect(ctrl.changeScope("")).toBe("");
    ft.advance(500);
    expect(commits).toEqual([]);

    ctrl.reset("");
    ctrl.setDraft("new tab");
    expect(ctrl.changeScope("")).toBeNull();
    ft.advance(500);
    expect(commits).toEqual(["new tab"]);
  });

  test("tab reset cancels pending debounce timers without committing stale search", () => {
    const ft = fakeTimers();
    const commits: string[] = [];
    const ctrl = createDebouncedUrlSearchController("foo", (v) => commits.push(v), 200, ft.timers);
    let draft = ctrl.setDraft("foobar");
    expect(ft.pendingCount()).toBe(1);
    draft = ctrl.reset("");
    expect(draft).toBe("");
    expect(ft.pendingCount()).toBe(0);
    ft.advance(500);
    expect(commits).toEqual([]);
  });
});

describe("resolveTeamRoute directTeam precedence", () => {
  const teams = [
    { id: "t1", slug: "acme", name: "Acme", role: "owner", locked: false },
    { id: "t2", slug: "locked-co", name: "Locked Co", role: "member", locked: true },
  ];

  test("prefers directTeam over stale cached query.error and stale query.data when query is disabled", () => {
    const res = resolveTeamRoute(teams, "acme", {
      data: { id: "t2", slug: "old-slug" },
      error: new Error("cached 404"),
      isPending: true,
    });
    expect(res.directTeam?.id).toBe("t1");
    expect(res.team?.id).toBe("t1");
    expect(res.resolvedSlug).toBe("acme");
    expect(res.error).toBeNull();
    expect(res.isPending).toBe(false);
  });

  test("preserves directTeam.locked 2FA gate even when cached lookup has an unrelated error or slug", () => {
    const res = resolveTeamRoute(teams, "locked-co", {
      data: { id: "t1", slug: "acme" },
      error: new Error("stale error"),
      isPending: false,
    });
    expect(res.team?.id).toBe("t2");
    expect(res.team?.locked).toBe(true);
    expect(res.resolvedSlug).toBe("locked-co");
    expect(res.error).toBeNull();
  });

  test("falls back to lookup result and errors when directTeam is absent (historical slug)", () => {
    const renamed = resolveTeamRoute(teams, "legacy-acme", {
      data: { id: "t1", slug: "acme" },
      error: null,
      isPending: false,
    });
    expect(renamed.directTeam).toBeUndefined();
    expect(renamed.team?.id).toBe("t1");
    expect(renamed.resolvedSlug).toBe("acme");

    const err = new Error("Not found");
    const failed = resolveTeamRoute(teams, "missing", {
      data: undefined,
      error: err,
      isPending: false,
    });
    expect(failed.error).toBe(err);
    expect(failed.team).toBeUndefined();
  });
});

describe("pre-paint theme & embed script parity with share route", () => {
  function runPrePaint(opts: {
    pathname: string;
    search?: string;
    storedTheme?: string | null;
    prefersDark?: boolean;
    initialEmbedAttr?: string | null;
  }) {
    const classes = new Set<string>();
    const attrs = new Map<string, string>();
    if (opts.initialEmbedAttr != null) attrs.set("data-evumi-embed", opts.initialEmbedAttr);
    const storage = new Map<string, string>();
    if (opts.storedTheme) storage.set("evumi-theme", opts.storedTheme);

    const ctx = {
      location: { pathname: opts.pathname, search: opts.search ?? "" },
      URLSearchParams,
      localStorage: { getItem: (k: string) => storage.get(k) ?? null },
      matchMedia: () => ({ matches: Boolean(opts.prefersDark) }),
      document: {
        documentElement: {
          classList: { add: (c: string) => classes.add(c), remove: (c: string) => classes.delete(c) },
          setAttribute: (k: string, v: string) => attrs.set(k, v),
          removeAttribute: (k: string) => attrs.delete(k),
        },
      },
    };
    runInNewContext(PRE_PAINT_THEME_SCRIPT, ctx);
    return { dark: classes.has("dark"), embedAttr: attrs.get("data-evumi-embed") ?? null };
  }

  test("matches validateSiteSearch embed parsing strictly (accepts embed=true, rejects embed=1) and cleans stale marker", () => {
    // Parity check with validateSiteSearch
    expect(validateSiteSearch({ embed: "true" }, settingSections).embed).toBe(true);
    expect(validateSiteSearch({ embed: "1" }, settingSections).embed).toBeUndefined();

    // Valid 6-char public share with embed=true
    expect(isShareEmbedLocation("/share/abc123", "?embed=true")).toBe(true);
    expect(runPrePaint({ pathname: "/share/abc123", search: "?embed=true", storedTheme: "light", prefersDark: true })).toEqual({
      dark: true,
      embedAttr: "true",
    });

    // embed=1 MUST NOT set data-evumi-embed and MUST remove a pre-existing marker
    expect(isShareEmbedLocation("/share/abc123", "?embed=1")).toBe(false);
    expect(runPrePaint({ pathname: "/share/abc123", search: "?embed=1", storedTheme: "light", initialEmbedAttr: "true" })).toEqual({
      dark: false,
      embedAttr: null,
    });

    // Explicit ?theme=light overrides stored dark theme on valid named share link
    expect(runPrePaint({ pathname: "/share/namedshare12", search: "?embed=true&theme=light", storedTheme: "dark", prefersDark: true })).toEqual({
      dark: false,
      embedAttr: "true",
    });

    // Extra subpaths on 7-64 char named share links or non-share routes never set embed or override theme
    expect(isShareEmbedLocation("/share/namedshare12/pages", "?embed=true")).toBe(false);
    expect(isShareEmbedLocation("/sites", "?embed=true")).toBe(false);
    expect(runPrePaint({ pathname: "/share/namedshare12/pages", search: "?embed=true&theme=light", storedTheme: "dark", initialEmbedAttr: "true" })).toEqual({
      dark: true,
      embedAttr: null,
    });
    expect(runPrePaint({ pathname: "/sites", search: "?embed=true", storedTheme: "light", initialEmbedAttr: "true" })).toEqual({
      dark: false,
      embedAttr: null,
    });
  });
});

describe("synchronous scoped pagination (DetailPage / BotPage)", () => {
  test("resets page synchronously on range/filter scope change without issuing a stale-offset render", () => {
    const scopeA = JSON.stringify(["7d", null, null, []]);
    const scopeB = JSON.stringify(["30d", null, null, []]);

    // User paginates to page 3 within scopeA
    let state = { scope: scopeA, value: 0 };
    state = updateScopedState(state, scopeA, 0, (p) => p + 1);
    state = updateScopedState(state, scopeA, 0, (p) => p + 1);
    state = updateScopedState(state, scopeA, 0, (p) => p + 1);
    expect(resolveScopedState(state, scopeA, 0)).toBe(3);

    // Date range changes to scopeB -> synchronously resolves to 0 (offset=0), NEVER stale 3 (offset=75)
    expect(resolveScopedState(state, scopeB, 0)).toBe(0);

    // Clicking "Next" in scopeB increments from 0 -> 1 (not 3 -> 4!)
    state = updateScopedState(state, scopeB, 0, (p) => p + 1);
    expect(resolveScopedState(state, scopeB, 0)).toBe(1);
  });
});

describe("filter value labels", () => {
  test("typed labels and codes resolve to stored values", () => {
    expect(storedValue("美国", "country", "zh-CN")).toBe("US");
    expect(storedValue(" us ", "country", "zh-CN")).toBe("US");
    // Retired codes (DD, BU) share these labels.
    expect(storedValue("Germany", "country", "en")).toBe("DE");
    expect(storedValue(displayName("MM", "country", "en"), "country", "en")).toBe("MM");
    expect(storedValue(displayName("Mobile", "device", "zh-CN"), "device", "zh-CN")).toBe("Mobile");
    expect(storedValue("us", "city", "en")).toBe("us");
    expect(storedValue("nowhere", "country", "en")).toBe("nowhere");
  });
  test("only Evumi's own values are translated", () => {
    expect(displayName("Mobile", "utm_source", "zh-CN")).toBe("Mobile");
    expect(displayName("Mobile", "device", "zh-CN")).not.toBe("Mobile");
    expect(displayName("constructor", "channel", "en")).toBe("constructor");
  });
});
