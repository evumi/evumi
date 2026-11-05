import type { ButtonHTMLAttributes, ReactNode } from "react";
import { useEvumi } from "./provider";
import { EvumiError } from "./errors";

export function Panel({ title, actions, children }: { title?: string; actions?: ReactNode; children: ReactNode }) {
  return (
    <section className="ev:flex ev:min-w-0 ev:flex-col ev:gap-3 ev:rounded-[var(--evumi-radius)] ev:bg-[var(--evumi-card)] ev:p-4 ev:text-[var(--evumi-card-foreground)]">
      {title || actions ? (
        <header className="ev:flex ev:flex-wrap ev:items-center ev:justify-between ev:gap-2">
          {title ? <h2 className="ev:text-[0.9375rem] ev:font-semibold">{title}</h2> : <span />}
          {actions}
        </header>
      ) : null}
      {children}
    </section>
  );
}

export function Button({ variant = "secondary", className = "", ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: "primary" | "secondary" | "ghost" }) {
  const tone =
    variant === "primary"
      ? "ev:bg-[var(--evumi-primary)] ev:text-[var(--evumi-primary-foreground)]"
      : variant === "ghost"
        ? "ev:text-[var(--evumi-foreground)] ev:hover:bg-[var(--evumi-accent)]"
        : "ev:bg-[var(--evumi-secondary)] ev:text-[var(--evumi-secondary-foreground)] ev:hover:bg-[var(--evumi-accent)]";
  return (
    <button
      type="button"
      className={`ev:inline-flex ev:h-8 ev:cursor-pointer ev:items-center ev:justify-center ev:gap-1 ev:rounded-[var(--evumi-radius)] ev:px-3 ev:text-[0.8125rem] ev:font-medium ev:disabled:cursor-not-allowed ev:disabled:opacity-50 ${tone} ${className}`}
      {...props}
    />
  );
}

export const selectClass =
  "ev:h-8 ev:rounded-[var(--evumi-radius)] ev:border ev:border-[var(--evumi-border)] ev:bg-[var(--evumi-background)] ev:px-2 ev:text-[0.8125rem] ev:text-[var(--evumi-foreground)]";

export const inputClass =
  "ev:h-8 ev:min-w-0 ev:rounded-[var(--evumi-radius)] ev:border ev:border-[var(--evumi-border)] ev:bg-[var(--evumi-background)] ev:px-2 ev:text-[0.8125rem] ev:text-[var(--evumi-foreground)]";

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="ev:flex ev:min-w-0 ev:flex-col ev:gap-1 ev:text-xs ev:font-medium">
      <span>{label}</span>
      {children}
    </label>
  );
}

export function Skeleton({ className = "" }: { className?: string }) {
  return <div aria-hidden="true" className={`ev:animate-pulse ev:rounded-[var(--evumi-radius)] ev:bg-[var(--evumi-muted-surface)] ${className}`} />;
}

export function Notice({ tone = "neutral", children }: { tone?: "neutral" | "error"; children: ReactNode }) {
  const color = tone === "error" ? "ev:text-[var(--evumi-destructive)]" : "ev:text-[var(--evumi-muted-foreground)]";
  return <p role={tone === "error" ? "alert" : "status"} className={`ev:text-[0.8125rem] ${color}`}>{children}</p>;
}

export function ErrorState({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  const { messages } = useEvumi();
  const code = error instanceof EvumiError ? error.code : "";
  const text =
    code === "forbidden" || code === "not_found"
      ? messages.noAccess
      : code === "rate_limited"
        ? messages.rateLimited
        : code === "analytics_unsupported_version" || code === "unsupported_version"
          ? messages.unsupportedVersion
          : error instanceof Error && error.message
            ? error.message
            : messages.unavailable;
  return (
    <div className="ev:flex ev:flex-col ev:items-start ev:gap-2">
      <Notice tone="error">{text}</Notice>
      {onRetry ? <Button onClick={onRetry}>{messages.retry}</Button> : null}
    </div>
  );
}
