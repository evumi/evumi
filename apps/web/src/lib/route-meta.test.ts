import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { noIndexHead, ogImageUrl } from "./route-meta";
import { siteRouteOptions } from "./site-routes";

const routesDir = resolve(import.meta.dir, "../routes");
const readRoute = (name: string) => readFileSync(resolve(routesDir, name), "utf8");

describe("robots meta directives", () => {
	test("noIndexHead emits noindex,nofollow and is included in siteRouteOptions", () => {
		expect(noIndexHead()).toEqual({
			meta: [{ name: "robots", content: "noindex,nofollow" }],
		});
		expect(siteRouteOptions.head()).toEqual({
			meta: [{ name: "robots", content: "noindex,nofollow" }],
		});
	});

	test("public routes and root layout omit blanket noindex", () => {
		for (const file of ["__root.tsx", "index.tsx", "docs.index.tsx", "docs.$.tsx", "sites.tsx"]) {
			const content = readRoute(file);
			expect(content).not.toContain("noindex");
			expect(content).not.toContain("noIndexHead");
		}
	});

	test("private, auth, settings, consent, and unlisted share routes apply noIndexHead", () => {
		for (const file of [
			"login.tsx",
			"register.tsx",
			"invitations.$invitationId.tsx",
			"oauth.consent.tsx",
			"$teamSlug.sites.tsx",
			"$teamSlug.rollup.tsx",
			"sites.new.tsx",
			"share.$publicSiteId.tsx",
			"share.$publicSiteId.index.tsx",
			"share.$publicSiteId.$view.tsx",
			"$domain.index.tsx",
			"$domain.$view.tsx",
			"$domain.settings.$section.tsx",
			"$domain.settings.imports.$source.tsx",
			"settings.admin.tsx",
			"settings.api-keys.tsx",
			"settings.profile.tsx",
			"settings.security.tsx",
			"teams.$teamId.settings.tsx",
		]) {
			expect(readRoute(file)).toContain("noIndexHead");
		}
		for (const file of [
			"$domain.tsx",
			"share.$publicSiteId.tsx",
		]) {
			expect(readRoute(file)).toContain("siteRouteOptions");
		}
	});

	test("ogImageUrl resolves absolute origin when APP_URL is configured and static og-image exists", () => {
		expect(ogImageUrl("https://analytics.example.com/app", "")).toBe(
			"https://analytics.example.com/og-image.png",
		);
		expect(ogImageUrl("", "https://app.example.com")).toBe(
			"https://app.example.com/og-image.png",
		);
		expect(ogImageUrl("not-a-url", "null")).toBe("/og-image.png");
		expect(ogImageUrl("", "")).toBe("/og-image.png");
		expect(existsSync(resolve(import.meta.dir, "../../public/og-image.png"))).toBe(true);
		const root = readRoute("__root.tsx");
		expect(root).toContain("og:image");
		expect(root).toContain("twitter:card");
		expect(root).toContain("summary_large_image");
	});
});
