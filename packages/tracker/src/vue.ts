import { inject, type App, type InjectionKey } from "vue";
import type { Router, RouteLocationNormalizedLoaded } from "vue-router";
import type { Tracker } from "./index.js";
const key: InjectionKey<Tracker> = Symbol("evumi.tracker");
export function useEvumi(): Tracker {
  const tracker = inject(key);
  if (!tracker) throw new Error("Install createEvumiPlugin before useEvumi");
  return tracker;
}
/** No browser access on the server. Failed/aborted navigations are ignored. */
export function installVueRouter(tracker: Tracker, router: Router): () => void {
  if (typeof window === "undefined") return () => {};
  let active = true;
  const observe = (to: RouteLocationNormalizedLoaded) => {
    if (active) void tracker.pageview({ url: to.fullPath, routeTemplate: to.matched[to.matched.length - 1]?.path });
  };
  const remove = router.afterEach((to, _from, failure) => { if (!failure) observe(to); });
  // afterEach and isReady may both report the first navigation; the shared core deduplicates it.
  void router.isReady().then(() => observe(router.currentRoute.value), () => {});
  return () => { active = false; remove(); };
}
export function createEvumiPlugin({ tracker, router }: { tracker: Tracker; router: Router }) {
  return { install(app: App) {
    app.provide(key, tracker);
    const remove = installVueRouter(tracker, router);
    app.onUnmount(remove);
  } };
}

/** @deprecated Pre-Evumi names, retained for existing local SDK consumers. */
export { createEvumiPlugin as createMizuPlugin, useEvumi as useMizu };
