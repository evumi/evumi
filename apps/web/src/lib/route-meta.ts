export const noIndexHead = () => ({
	meta: [{ name: "robots", content: "noindex,nofollow" }],
});

export const OG_IMAGE_PATH = "/og-image.png";
export const OG_IMAGE_WIDTH = "1280";
export const OG_IMAGE_HEIGHT = "640";
export const OG_IMAGE_ALT = "Evumi — Self-hosted web analytics built on DuckDB";

export function ogImageUrl(appUrl?: string, windowOrigin?: string): string {
	const raw =
		appUrl !== undefined
			? appUrl.trim()
			: typeof process !== "undefined"
				? (process.env?.APP_URL?.trim() ?? "")
				: "";
	if (raw) {
		try {
			const parsed = new URL(raw);
			if (parsed.protocol === "http:" || parsed.protocol === "https:") {
				return `${parsed.origin}${OG_IMAGE_PATH}`;
			}
		} catch {
			// Ignore malformed APP_URL and fall back below.
		}
	}
	const origin =
		windowOrigin !== undefined
			? windowOrigin.trim()
			: typeof window !== "undefined"
				? (window.location?.origin ?? "")
				: "";
	if (origin && (origin.startsWith("http://") || origin.startsWith("https://"))) {
		return `${origin}${OG_IMAGE_PATH}`;
	}
	return OG_IMAGE_PATH;
}
