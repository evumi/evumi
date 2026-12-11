import { localizeError } from "@evumi/i18n";
import * as m from "@evumi/i18n/messages";
export class ApiError extends Error {
	constructor(
		public status: number,
		message: string,
		/** The server's machine-readable reason, when it gave one (for example two_factor_required). */
		public code?: string,
	) {
		super(message);
	}
}
/** The refusal of a team that requires two-factor authentication from a member who has not enabled it. */
export const TWO_FACTOR_REQUIRED = "two_factor_required";
export function isTwoFactorRequired(error: unknown): boolean {
	return error instanceof ApiError && error.status === 403 && error.code === TWO_FACTOR_REQUIRED;
}
function errorCode(data: unknown): string | undefined {
	if (!data || typeof data !== "object" || Array.isArray(data)) return undefined;
	const { code } = data as { code?: unknown };
	return typeof code === "string" && code ? code : undefined;
}

/**
 * The body of an API response as JSON, or undefined when it is empty or not JSON. An ingress
 * or platform answers with an HTML page when no instance can serve (502, 503, 504), and a
 * proxy may cut a body short: neither is a reason to show the user a JSON parse error.
 */
export async function readJson(response: Response): Promise<unknown> {
	return (await readBody(response)).data;
}

/** The parsed body, and whether there was a body that is not JSON (a page, a cut-off answer). */
async function readBody(response: Response): Promise<{ data: unknown; notJson: boolean }> {
	let text: string;
	try {
		text = await response.text();
	} catch (error) {
		// A request the caller gave up on stays an abort: callers tell it from a failure.
		if (error instanceof Error && error.name === "AbortError") throw error;
		return { data: undefined, notJson: true };
	}
	if (!text.trim()) return { data: undefined, notJson: false };
	try {
		return { data: JSON.parse(text), notJson: false };
	} catch {
		return { data: undefined, notJson: true };
	}
}

/**
 * The message for a failed response. The server's own error text is shown only when it came as
 * the API's JSON; a page or other content from a gateway never reaches the user. Without one,
 * gateway statuses say the service is unavailable and can be retried.
 */
export function apiErrorMessage(status: number, data: unknown, fallback: string = m.request_failed_126fbf()): string {
	if (data && typeof data === "object" && !Array.isArray(data)) {
		const { error, message } = data as { error?: unknown; message?: unknown };
		const text = typeof error === "string" && error ? error : typeof message === "string" && message ? message : "";
		if (text) return localizeError(text);
	}
	if (status === 429) return m.too_many_requests_please_try_71851e();
	if (status === 502 || status === 503 || status === 504) return m.service_temporarily_unavailable_retry_5b03d1();
	return fallback;
}

export async function api<T>(
	path: string,
	body?: unknown,
	method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
	/** Pass TanStack Query's signal so superseded or unmounted report cards stop their server query. */
	signal?: AbortSignal,
): Promise<T> {
	const response = await fetch(path, {
		signal,
		credentials: "same-origin",
		method: method || (body ? "POST" : "GET"),
		headers: body ? { "content-type": "application/json" } : undefined,
		body: body ? JSON.stringify(body) : undefined,
	});
	const { data, notJson } = await readBody(response);
	if (!response.ok) throw new ApiError(response.status, apiErrorMessage(response.status, data), errorCode(data));
	// A success that is not JSON (a page from something in between) is not data. An empty
	// success is: some endpoints answer nothing.
	if (notJson) throw new ApiError(response.status, m.service_temporarily_unavailable_retry_5b03d1());
	return data as T;
}
