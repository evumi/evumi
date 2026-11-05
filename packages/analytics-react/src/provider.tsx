import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createContext, useContext, useEffect, useMemo, useState, type CSSProperties, type ReactNode } from "react";
import { messagesFor, type Locale, type Messages } from "./i18n";
import type { EvumiClient } from "./types";

export type ThemeTokens = Partial<Record<`--evumi-${string}`, string>>;
export type EvumiTheme = "light" | "dark" | "system" | ThemeTokens;
export type Density = "comfortable" | "compact";

type EvumiContextValue = {
  client: EvumiClient;
  locale: Locale;
  messages: Messages;
  density: Density;
  timeZone?: string;
  assetBase?: string;
};

const EvumiContext = createContext<EvumiContextValue | null>(null);

export function EvumiProvider({
  client,
  locale = "en",
  theme = "system",
  density = "comfortable",
  queryClient,
  timeZone,
  assetBase,
  children,
}: {
  client: EvumiClient;
  locale?: Locale;
  theme?: EvumiTheme;
  density?: Density;
  queryClient?: QueryClient;
  timeZone?: string;
  /** Serves `{kind}.svg` brand marks from this URL instead of the bundled ones. */
  assetBase?: string;
  children: ReactNode;
}) {
  const [ownQueryClient] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: false } } }),
  );
  const value = useMemo<EvumiContextValue>(
    () => ({ client, locale, messages: messagesFor(locale), density, timeZone, assetBase }),
    [client, locale, density, timeZone, assetBase],
  );
  const mode = typeof theme === "string" ? theme : "system";
  const [systemDark, setSystemDark] = useState(() => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-color-scheme: dark)").matches);
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const update = () => setSystemDark(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);
  const tokens = typeof theme === "string" ? undefined : (theme as CSSProperties);
  return (
    <QueryClientProvider client={queryClient ?? ownQueryClient}>
      <EvumiContext.Provider value={value}>
        <div className={`evumi-root${mode === "dark" || (mode === "system" && systemDark) ? " dark" : ""}`} data-theme={mode} data-density={density} lang={locale} style={tokens}>
          {children}
        </div>
      </EvumiContext.Provider>
    </QueryClientProvider>
  );
}

export function useEvumi(): EvumiContextValue {
  const value = useContext(EvumiContext);
  if (!value) throw new Error("EvumiAnalytics must be rendered inside EvumiProvider");
  return value;
}
