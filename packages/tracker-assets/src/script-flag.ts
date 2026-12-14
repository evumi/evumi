type FlagHost = { __evumiScriptFlags?: Record<string, boolean> };

export function currentTrackerScript(): Element | null {
  return document.currentScript || (document.getElementById ? document.getElementById("plausible") : null);
}

/** Enables a hosted script add-on via `data-*` attribute or legacy filename flag (`data-*="false"` disables). */
export function isHostedAddonEnabled(script: Element | null, attr: string, flag: string): boolean {
  const raw = script?.getAttribute(attr);
  if (raw != null) {
    const v = raw.trim().toLowerCase();
    return v !== "false" && v !== "0";
  }
  if ((window as unknown as FlagHost).__evumiScriptFlags?.[flag]) return true;
  const src = script?.getAttribute("src") ?? (script as { src?: string } | null)?.src;
  if (src) {
    try {
      const m = /^(?:script|plausible)((?:\.[a-z-]+)*)\.js$/.exec(
        new URL(src, location.href).pathname.split("/").pop() || "",
      );
      return !!m && m[1]!.split(".").includes(flag);
    } catch {}
  }
  return false;
}
