import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { apiSpecification } from "@evumi/shared";
import metadata from "../../../../../package.json";
import navigation from "../../../../../docs-site/docs.json";
import { docManifest, findDocMeta } from "./manifest";

const docsDir = resolve(import.meta.dir, "../../../../../docs-site");

describe("docs manifest", () => {
	test("stays in sync with docs-site MDX pages and OpenAPI operations", () => {
		const expected: { slug: string; title: string; group: string; description: string }[] = [];
		for (const tab of navigation.navigation.tabs) {
			for (const group of tab.groups || []) {
				for (const slug of group.pages) {
					const source = readFileSync(resolve(docsDir, `${slug}.mdx`), "utf8");
					const match = source.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
					const field = (name: string) =>
						match?.[1]?.match(new RegExp(`^${name}: "(.*)"$`, "m"))?.[1] || "";
					expected.push({
						slug,
						title: field("title"),
						group: group.group,
						description: field("description"),
					});
				}
			}
		}
		const spec = apiSpecification(metadata.version);
		for (const [path, methods] of Object.entries(spec.paths)) {
			for (const [method, operation] of Object.entries(methods) as [string, any][]) {
				expected.push({
					slug: `api/${operation.operationId}`,
					title: operation.summary,
					group: `${operation.tags[0]} API`,
					description: `${method.toUpperCase()} ${path}`,
				});
			}
		}

		expect(docManifest).toEqual(expected);
	});

	test("resolves known slugs and returns undefined for unknown ones", () => {
		expect(findDocMeta("index")?.title).toBe("Evumi documentation");
		expect(findDocMeta("guides/quickstart")?.group).toBe("Get started");
		expect(findDocMeta("api/post_api_v2_query")?.description).toBe("POST /api/v2/query");
		expect(findDocMeta("guides/does-not-exist")).toBeUndefined();
	});
});
