import { useEvumi } from "./provider";
import type { Provider } from "./types";

/** Bundled marks; a host can replace them with `assetBase` and files named `{kind}.svg`. */
export function ProviderMark({ provider }: { provider: Provider }) {
  const { assetBase } = useEvumi();
  if (assetBase) {
    return <img src={`${assetBase.replace(/\/+$/, "")}/${provider.kind}.svg`} alt="" width={16} height={16} />;
  }
  const dash = provider.kind === "discovered" ? "3 2" : undefined;
  return (
    <svg viewBox="0 0 16 16" width={16} height={16} aria-hidden="true" focusable="false">
      <circle cx="8" cy="8" r="6.5" fill={provider.kind === "managed" ? "var(--evumi-primary)" : "none"} stroke="var(--evumi-primary)" strokeWidth={1.5} strokeDasharray={dash} />
      <path d="M5 8h6M8 5v6" stroke={provider.kind === "managed" ? "var(--evumi-primary-foreground)" : "var(--evumi-primary)"} strokeWidth={1.5} strokeLinecap="round" />
    </svg>
  );
}
