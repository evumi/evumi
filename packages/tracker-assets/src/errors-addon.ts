/**
 * JavaScript error tracking for sites that use the hosted script tag. Included in hosted
 * scripts and activated by `<script data-js-errors ...>` (or the legacy `.js-errors.`
 * script filename flag). Runs right after the capture script installed `window.plausible`.
 * Errors go through the same call a page would make by hand: the site's own data-domain,
 * exclusions, opt-out and delivery apply unchanged.
 *
 * Optional attributes on the script tag: data-release="2.3.1", data-error-sample-rate="0.5"
 * (0 to 1) and data-own-origins="https://static.example.com,https://cdn.example.com".
 */
import { createBrowserErrorReporter, installErrorHandlers } from "../../tracker/src/errors";
import { currentTrackerScript, isHostedAddonEnabled } from "./script-flag";

type Plausible = (name: string, options?: { props?: Record<string, string | number | boolean>; interactive?: boolean }) => void;
type Host = { plausible?: Plausible; __evumiErrors?: boolean };

const host = window as unknown as Host;
const script = currentTrackerScript();
// A script tag included twice must not report every error twice.
if (!host.__evumiErrors && isHostedAddonEnabled(script, "data-js-errors", "js-errors")) {
  host.__evumiErrors = true;
  const read = (name: string) => script?.getAttribute(name)?.trim() || undefined;
  const rate = Number(read("data-error-sample-rate"));
  installErrorHandlers(createBrowserErrorReporter({
    track(name, options) {
      // Read at error time: a Plausible script loaded later shares the same function.
      if (typeof host.plausible !== "function") return Promise.resolve({ status: "skipped" });
      host.plausible(name, { props: options?.props, interactive: options?.interactive });
      return Promise.resolve({ status: "sent" });
    },
  }, {
    release: read("data-release"),
    sampleRate: read("data-error-sample-rate") !== undefined && Number.isFinite(rate) ? rate : undefined,
    ownOrigins: read("data-own-origins")?.split(",").map(origin => origin.trim()).filter(Boolean),
  }));
}
