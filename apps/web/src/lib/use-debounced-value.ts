import { useCallback, useEffect, useRef, useState } from "react";

/**
 * Debounces a changing value so search inputs do not fire a report query on every keystroke.
 * Clearing back to an empty string updates immediately for instant reset feedback.
 */
export function useDebouncedValue<T>(value: T, delayMs = 200): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    if (value === "" || delayMs <= 0) {
      setDebounced(value);
      return;
    }
    const timer = setTimeout(() => setDebounced(value), delayMs);
    return () => clearTimeout(timer);
  }, [value, delayMs]);
  return debounced;
}

export function resolveScopedState<T>(
  entry: { scope: string; value: T },
  scopeKey: string,
  initialValue: T,
): T {
  return entry.scope === scopeKey ? entry.value : initialValue;
}

export function updateScopedState<T>(
  prev: { scope: string; value: T },
  scopeKey: string,
  initialValue: T,
  next: T | ((current: T) => T),
): { scope: string; value: T } {
  const current = resolveScopedState(prev, scopeKey, initialValue);
  const resolved =
    typeof next === "function" ? (next as (c: T) => T)(current) : next;
  return { scope: scopeKey, value: resolved };
}

/**
 * State that synchronously resets to `initialValue` on the exact render `scopeKey` changes,
 * avoiding a stale-value render (and wasted stale-offset query) before a `useEffect` can run.
 */
export function useScopedState<T>(
  scopeKey: string,
  initialValue: T,
): [T, (next: T | ((current: T) => T)) => void] {
  const [entry, setEntry] = useState<{ scope: string; value: T }>(() => ({
    scope: scopeKey,
    value: initialValue,
  }));
  const value = resolveScopedState(entry, scopeKey, initialValue);
  const setValue = useCallback(
    (next: T | ((current: T) => T)) => {
      setEntry((prev) => updateScopedState(prev, scopeKey, initialValue, next));
    },
    [scopeKey, initialValue],
  );
  return [value, setValue];
}

export type TimerAdapter = {
  setTimeout(fn: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimeout(id: ReturnType<typeof setTimeout>): void;
};

const defaultTimers: TimerAdapter = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (id) => clearTimeout(id),
};

/**
 * Coordinates a local debounced search input with async URL query state:
 * - Only user edits schedule/dispatch URL commits; external Back/Forward URL updates never
 *   trigger a stale `commit()` overwrite and immediately cancel any unsent debounce timer.
 * - Async URL acknowledgements of our own recent commits never clobber subsequent fast typing.
 */
export function createDebouncedUrlSearchController(
  initialExternal: string,
  commit: (value: string) => void,
  delayMs = 200,
  timers: TimerAdapter = defaultTimers,
) {
  let lastExternal = initialExternal;
  let pendingCommits: string[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;

  const clearTimer = () => {
    if (timer !== null) {
      timers.clearTimeout(timer);
      timer = null;
    }
  };

  return {
    setDraft(next: string): string {
      clearTimer();
      if (next === "" || delayMs <= 0) {
        if (next !== lastExternal || pendingCommits.length > 0) {
          pendingCommits.push(next);
          commit(next);
        }
        return next;
      }
      timer = timers.setTimeout(() => {
        timer = null;
        if (next === lastExternal && pendingCommits.length === 0) return;
        pendingCommits.push(next);
        commit(next);
      }, delayMs);
      return next;
    },
    reset(value: string): string {
      clearTimer();
      pendingCommits = value !== lastExternal ? [value] : [];
      return value;
    },
    syncExternal(external: string, currentDraft: string): string {
      if (external === lastExternal) return currentDraft;
      lastExternal = external;
      const ackIndex = pendingCommits.indexOf(external);
      if (ackIndex !== -1) {
        pendingCommits.splice(0, ackIndex + 1);
        return currentDraft;
      }
      // Genuine external URL change (Back/Forward or route navigation): cancel pending debounce and adopt URL value.
      clearTimer();
      pendingCommits = [];
      return external;
    },
    dispose() {
      clearTimer();
    },
  };
}

export function useDebouncedUrlSearch(
  externalValue: string,
  onCommit: (value: string) => void,
  delayMs = 200,
) {
  const onCommitRef = useRef(onCommit);
  onCommitRef.current = onCommit;
  const controllerRef = useRef<ReturnType<typeof createDebouncedUrlSearchController> | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = createDebouncedUrlSearchController(
      externalValue,
      (value) => onCommitRef.current(value),
      delayMs,
    );
  }
  const [draft, setDraftState] = useState(externalValue);

  useEffect(() => {
    setDraftState((current) => controllerRef.current!.syncExternal(externalValue, current));
  }, [externalValue]);

  useEffect(() => () => controllerRef.current?.dispose(), []);

  const setDraft = useCallback((next: string) => {
    setDraftState(controllerRef.current!.setDraft(next));
  }, []);

  const reset = useCallback((value: string) => {
    setDraftState(controllerRef.current!.reset(value));
  }, []);

  return [draft, setDraft, reset] as const;
}
