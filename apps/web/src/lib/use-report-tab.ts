import { useEffect, useState } from "react";

/** Only presentation preferences are stored locally; date and filters come from the URL. */
export function useReportTab(siteId: string, group: string, allowed: readonly string[], fallback: string) {
  const key = `evumi:report-tab:${siteId}:${group}`;
  const [stored, setStored] = useState({ key: "", value: fallback });
  const value = stored.key === key && allowed.includes(stored.value) ? stored.value : fallback;
  useEffect(() => {
    try {
      const saved = localStorage.getItem(key);
      setStored({ key, value: saved && allowed.includes(saved) ? saved : fallback });
    } catch { setStored({ key, value: fallback }); }
  }, [key, fallback]);
  const select = (next: string) => {
    if (!allowed.includes(next)) return;
    setStored({ key, value: next });
    try { localStorage.setItem(key, next); } catch { /* Storage may be disabled. */ }
  };
  return [value, select] as const;
}
