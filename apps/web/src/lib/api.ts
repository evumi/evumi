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
	method?: "GET" | "POST" | "PUT" | "DELETE",
): Promise<T> {
	const response = await fetch(path, {
		credentials: "same-origin",
		method: method || (body ? "POST" : "GET"),
		headers: body ? { "content-type": "application/json" } : undefined,
		body: body ? JSON.stringify(body) : undefined,
	});
	const data = await response.json();
	if (!response.ok)
		throw new ApiError(
			response.status,
			data.error || data.message || "请求失败",
		);
	return data;
}
