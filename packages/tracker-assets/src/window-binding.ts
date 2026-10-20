/**
 * Runs before the unchanged upstream legacy script. Upstream assigns `window.plausible` to its own
 * track(), which would hijack a Plausible script on the same page (manual goals) or, loaded first,
 * stop Plausible's `pa-` snippet from initializing. Instead `window.plausible` becomes one shared
 * function: calls reach both trackers, while the page's and Plausible's properties (`o`, `q`, `l`,
 * `init`) stay theirs. Evumi exposes only `l`, `v` and the call itself.
 */
type Tracker = ((...args: unknown[]) => unknown) & Record<PropertyKey, unknown>;
let ours: Tracker | undefined, theirs: Tracker | undefined, installing = true;
try {
  const descriptor = Object.getOwnPropertyDescriptor(window, "plausible");
  // A non-configurable or accessor property (e.g. another Evumi script) keeps upstream behavior.
  if (!descriptor || (descriptor.configurable && "value" in descriptor)) {
    theirs = descriptor?.value;
    // A Plausible `pa-` snippet that has not loaded its script yet (init()/o set, no tracker).
    const pending = () => !!theirs && typeof theirs.l === "undefined" && ("o" in theirs || "init" in theirs);
    // Arrow target: no non-configurable `prototype` to constrain the proxy traps.
    const shared: Tracker = new Proxy((() => {}) as unknown as Tracker, {
      apply(_target, self, args) {
        const result = ours?.apply(self, args);
        // A loaded Plausible tracks the call; a snippet stub or pending snippet queues it for its script.
        if (typeof theirs === "function") theirs.apply(self, args);
        else if (pending()) ((theirs!.q ??= []) as unknown[][]).push(args);
        return result;
      },
      get(_target, key) {
        if (installing) return ours?.[key];
        if (theirs && key in Object(theirs)) return theirs[key];
        // Plausible's init() skips when `l` is set; report it only once no Plausible snippet waits.
        return key === "l" && pending() ? undefined : ours?.[key];
      },
      set(_target, key, value) {
        // Upstream's window.plausible.init would re-run Evumi's init from a later Plausible snippet.
        if (installing) { if (ours && key !== "init") ours[key] = value; }
        else (theirs ??= {} as Tracker)[key] = value;
        return true;
      },
    });
    Object.defineProperty(window, "plausible", {
      configurable: true, enumerable: true,
      // Until upstream installs its tracker, readers (its queue replay) see the page's own value.
      get: () => (ours ? shared : theirs),
      set(value: Tracker) {
        if (value === shared) return;
        if (installing) ours = value;
        else theirs = value;
      },
    });
  }
} catch {
  /* Frozen or exotic window: upstream assigns window.plausible directly. */
}
/** Upstream initialization finished; later assignments belong to another Plausible script. */
export function installed() {
  installing = false;
}
