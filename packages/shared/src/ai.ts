/**
 * Instance-level configuration of the in-app AI assistant ("Ask"), read from the environment.
 * The feature is off unless an AI_* value is set. Every problem is reported together and stops
 * startup, so a half-written configuration never silently runs without the assistant.
 */
export type AiProviderKind = "anthropic" | "openai-compatible";

export type AiConfig = {
  provider: AiProviderKind;
  apiKey: string | null;
  model: string;
  /** Provider API root without a trailing slash. */
  baseUrl: string;
  /** Tool calls the model may make while answering one question. */
  maxToolCalls: number;
  /** Requests one member may start per UTC day; 0 means no cap. */
  userDailyRequests: number;
  /** Wall-clock budget for one answer, in milliseconds. */
  timeoutMs: number;
};

export const AI_PROVIDERS = ["anthropic", "openai-compatible"] as const;
export const AI_DEFAULT_ANTHROPIC_MODEL = "claude-opus-5-5";
export const AI_DEFAULT_ANTHROPIC_BASE_URL = "https://api.anthropic.com";
export const AI_DEFAULT_MAX_TOOL_CALLS = 8;
export const AI_DEFAULT_USER_DAILY_REQUESTS = 100;
export const AI_DEFAULT_TIMEOUT_SECONDS = 90;

const KEYS = [
  "AI_PROVIDER", "AI_API_KEY", "AI_MODEL", "AI_BASE_URL",
  "AI_MAX_TOOL_CALLS", "AI_USER_DAILY_REQUESTS", "AI_TIMEOUT_SECONDS",
] as const;
type Key = (typeof KEYS)[number];

/** What /health/ready reports: no key, no endpoint credentials. */
export type AiStatus = { configured: false } | { configured: true; provider: AiProviderKind; model: string };
export function aiStatus(config: Pick<AiConfig, "provider" | "model"> | null | undefined): AiStatus {
  return config ? { configured: true, provider: config.provider, model: config.model } : { configured: false };
}

export function aiConfigFromEnv(env: Record<string, string | undefined> = process.env): AiConfig | null {
  const value = (key: Key) => env[key]?.trim() || undefined;
  if (!KEYS.some(value)) return null;
  const problems: string[] = [];
  const integer = (key: Key, fallback: number, min: number, max: number) => {
    const raw = value(key);
    if (raw === undefined) return fallback;
    const parsed = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
      problems.push(`${key} must be a whole number from ${min} to ${max}`);
      return fallback;
    }
    return parsed;
  };
  const rawProvider = value("AI_PROVIDER");
  let provider: AiProviderKind = "anthropic";
  if (!rawProvider) problems.push(`AI_PROVIDER is required (${AI_PROVIDERS.join(" or ")})`);
  else if (!(AI_PROVIDERS as readonly string[]).includes(rawProvider)) problems.push(`AI_PROVIDER must be ${AI_PROVIDERS.join(" or ")}`);
  else provider = rawProvider as AiProviderKind;

  const apiKey = value("AI_API_KEY") ?? null;
  if (provider === "anthropic" && rawProvider && !apiKey) problems.push("AI_API_KEY is required for the anthropic provider");
  if (apiKey && /\s/.test(apiKey)) problems.push("AI_API_KEY must not contain whitespace");

  let model = value("AI_MODEL");
  if (!model) {
    if (provider === "anthropic") model = AI_DEFAULT_ANTHROPIC_MODEL;
    else if (rawProvider) problems.push("AI_MODEL is required for the openai-compatible provider");
  } else if (model.length > 200 || /\s/.test(model)) problems.push("AI_MODEL is not a valid model name");

  let baseUrl = value("AI_BASE_URL");
  if (!baseUrl) {
    if (provider === "anthropic") baseUrl = AI_DEFAULT_ANTHROPIC_BASE_URL;
    else if (rawProvider) problems.push("AI_BASE_URL is required for the openai-compatible provider (for example https://api.openai.com/v1 or http://localhost:11434/v1)");
  } else {
    try {
      const url = new URL(baseUrl);
      if (url.protocol !== "https:" && url.protocol !== "http:") problems.push("AI_BASE_URL must be an http(s) URL");
      else if (url.username || url.password || url.search || url.hash) problems.push("AI_BASE_URL must not contain credentials, a query string or a fragment");
      else baseUrl = url.href.replace(/\/+$/, "");
    } catch { problems.push("AI_BASE_URL is not a valid URL"); }
  }

  const maxToolCalls = integer("AI_MAX_TOOL_CALLS", AI_DEFAULT_MAX_TOOL_CALLS, 1, 20);
  const userDailyRequests = integer("AI_USER_DAILY_REQUESTS", AI_DEFAULT_USER_DAILY_REQUESTS, 0, 100000);
  const timeoutSeconds = integer("AI_TIMEOUT_SECONDS", AI_DEFAULT_TIMEOUT_SECONDS, 10, 600);
  if (problems.length) throw new Error(`Invalid AI assistant configuration:\n- ${problems.join("\n- ")}`);
  return { provider, apiKey, model: model!, baseUrl: baseUrl!, maxToolCalls, userDailyRequests, timeoutMs: timeoutSeconds * 1000 };
}
