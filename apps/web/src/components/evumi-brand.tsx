export function EvumiBrand({ subtitle = false, large = false }: { subtitle?: boolean; large?: boolean }) {
  return (
    <span className="inline-flex shrink-0 items-center gap-2">
      <img
        src="/brand/evumi-icon.png"
        alt=""
        aria-hidden="true"
        width={large ? 40 : 32}
        height={large ? 40 : 32}
        className={large ? "size-10 shrink-0" : "size-8 shrink-0"}
      />
      <span>Evumi</span>
      {subtitle && <span className="ml-0.5 hidden text-xs font-normal tracking-normal text-muted-foreground sm:inline">Analytics</span>}
    </span>
  );
}
