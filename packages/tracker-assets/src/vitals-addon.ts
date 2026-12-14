/**
 * Web Vitals for sites that use the hosted script tag. Included in hosted scripts and
 * activated by `<script data-web-vitals ...>` (or the legacy `.web-vitals.` script filename
 * flag). Runs right after the capture script installed `window.plausible`. Samples go
 * through the same call a page would make by hand: the site's own data-domain, exclusions
 * and delivery apply unchanged.
 */
import { captureWebVitals } from "../../tracker/src/vitals";
import { currentTrackerScript, isHostedAddonEnabled } from "./script-flag";

type Plausible = (name: string, options?: { props?: Record<string, string | number | boolean>; interactive?: boolean }) => void;
type Host = { plausible?: Plausible; __evumiWebVitals?: boolean };

const host = window as unknown as Host;
const script = currentTrackerScript();
// A script tag included twice must not report every metric twice.
if (!host.__evumiWebVitals && isHostedAddonEnabled(script, "data-web-vitals", "web-vitals")) {
  host.__evumiWebVitals = true;
  captureWebVitals({
    track(name, options) {
      // Read at flush time: a Plausible script loaded later shares the same function.
      if (typeof host.plausible !== "function") return Promise.resolve({ status: "skipped" });
      host.plausible(name, { props: options?.props, interactive: options?.interactive });
      return Promise.resolve({ status: "sent" });
    },
  });
}
