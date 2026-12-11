import { expect, test } from "bun:test";
import { aiConfigFromEnv, aiStatus } from "./ai";

test("the assistant is off when no AI_* value is set", () => {
  expect(aiConfigFromEnv({})).toBeNull();
  expect(aiConfigFromEnv({ AI_API_KEY: "  " })).toBeNull();
  expect(aiStatus(null)).toEqual({ configured: false });
});

test("anthropic needs only a key and defaults to the documented model and endpoint", () => {
  const config = aiConfigFromEnv({ AI_PROVIDER: "anthropic", AI_API_KEY: "sk-test" })!;
  expect(config).toMatchObject({ provider: "anthropic", model: "claude-opus-5-5", baseUrl: "https://api.anthropic.com", maxToolCalls: 8, userDailyRequests: 100, timeoutMs: 90000 });
  expect(aiStatus(config)).toEqual({ configured: true, provider: "anthropic", model: "claude-opus-5-5" });
  expect(JSON.stringify(aiStatus(config))).not.toContain("sk-test");
});

test("openai-compatible needs a model and endpoint; the key is optional", () => {
  const config = aiConfigFromEnv({ AI_PROVIDER: "openai-compatible", AI_MODEL: "llama3.1", AI_BASE_URL: "http://localhost:11434/v1/", AI_MAX_TOOL_CALLS: "3", AI_USER_DAILY_REQUESTS: "0", AI_TIMEOUT_SECONDS: "30" })!;
  expect(config).toMatchObject({ apiKey: null, baseUrl: "http://localhost:11434/v1", maxToolCalls: 3, userDailyRequests: 0, timeoutMs: 30000 });
});

test("partial or invalid settings fail with every problem named", () => {
  expect(() => aiConfigFromEnv({ AI_API_KEY: "sk-test" })).toThrow("AI_PROVIDER is required");
  expect(() => aiConfigFromEnv({ AI_PROVIDER: "anthropic" })).toThrow("AI_API_KEY is required");
  expect(() => aiConfigFromEnv({ AI_PROVIDER: "gemini", AI_API_KEY: "k" })).toThrow("AI_PROVIDER must be");
  expect(() => aiConfigFromEnv({ AI_PROVIDER: "openai-compatible" })).toThrow(/AI_MODEL is required[\s\S]*AI_BASE_URL is required/);
  expect(() => aiConfigFromEnv({ AI_PROVIDER: "openai-compatible", AI_MODEL: "m", AI_BASE_URL: "ftp://x" })).toThrow("http(s)");
  expect(() => aiConfigFromEnv({ AI_PROVIDER: "openai-compatible", AI_MODEL: "m", AI_BASE_URL: "https://u:p@x.test/v1" })).toThrow("credentials");
  expect(() => aiConfigFromEnv({ AI_PROVIDER: "anthropic", AI_API_KEY: "k", AI_MAX_TOOL_CALLS: "0" })).toThrow("AI_MAX_TOOL_CALLS");
  expect(() => aiConfigFromEnv({ AI_PROVIDER: "anthropic", AI_API_KEY: "k", AI_TIMEOUT_SECONDS: "5" })).toThrow("AI_TIMEOUT_SECONDS");
  expect(() => aiConfigFromEnv({ AI_PROVIDER: "anthropic", AI_API_KEY: "k", AI_USER_DAILY_REQUESTS: "-1" })).toThrow("AI_USER_DAILY_REQUESTS");
  try { aiConfigFromEnv({ AI_PROVIDER: "anthropic", AI_API_KEY: "secret value" }); } catch (error) { expect(String(error)).not.toContain("secret value"); }
});
