import { localizeError } from "@evumi/i18n";
import * as m from "@evumi/i18n/messages";
export class ApiError extends Error {
	constructor(
		public status: number,
		message: string,
	) {
		super(message);
	}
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
	const data = await response.json();
	if (!response.ok)
		throw new ApiError(
			response.status,
			localizeError(data.error || data.message || m.request_failed_126fbf()),
		);
	return data;
}
