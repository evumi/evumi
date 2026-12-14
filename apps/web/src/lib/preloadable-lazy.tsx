import { lazy, useState, type ComponentType } from "react";

export type PreloadableComponent<P extends object> = ComponentType<P> & {
  preload: () => Promise<{ default: ComponentType<P> }>;
  reset: () => void;
};

/**
 * Wraps `React.lazy` with synchronous resolution after `preload()` completes.
 *
 * Plain `React.lazy(() => import(...))` still starts in an uninitialized state even when
 * the underlying ES module was preloaded separately, causing `<Suspense>` to suspend on
 * first mount and trigger React 19's ~300–400 ms fallback throttle. Caching the resolved
 * component here lets preloaded views render synchronously with zero fallback stall, while:
 * - Locking the element target per mounted instance (`useState`) so a concurrent transition
 *   that began on `Lazy` never switches `elementType` from `Lazy` to `Comp` and wipes state.
 * - Recreating `Lazy` on explicit `preload()`/`reset()` after a failed mount (without
 *   recreating inside `.catch()`, which would cause infinite Suspense retry loops).
 * - Wrapping `loader` in `Promise.resolve().then(loader)` so synchronous throws become rejections.
 */
export function preloadableLazy<P extends object>(
  loader: () => Promise<ComponentType<P>>,
): PreloadableComponent<P> {
  let Resolved: ComponentType<P> | null = null;
  let pending: Promise<{ default: ComponentType<P> }> | null = null;
  let lazyInitialized = false;

  const load = () => {
    if (!pending) {
      pending = Promise.resolve()
        .then(loader)
        .then((Comp) => {
          Resolved = Comp;
          return { default: Comp };
        })
        .catch((error) => {
          pending = null;
          throw error;
        });
    }
    return pending;
  };

  const createLazy = () =>
    lazy(() => {
      lazyInitialized = true;
      return load();
    });

  let Lazy = createLazy();

  const reset = () => {
    if (!Resolved && !pending && lazyInitialized) {
      Lazy = createLazy();
      lazyInitialized = false;
    }
  };

  const preload = () => {
    reset();
    return load();
  };

  function Preloadable(props: P) {
    const [Target] = useState<ComponentType<P>>(
      () => Resolved ?? (Lazy as unknown as ComponentType<P>),
    );
    return <Target {...props} />;
  }

  return Object.assign(Preloadable, { preload, reset });
}
