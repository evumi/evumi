import { createFileRoute } from "@tanstack/react-router";
import { findDocMeta } from "../features/docs/manifest";
import { DocsPageLoader } from "../features/docs/lazy-docs-page";

const indexDoc = findDocMeta("index");

export const Route = createFileRoute("/docs/")({
	head: () => ({
		meta: [
			{ title: indexDoc?.title || "Evumi documentation" },
			...(indexDoc?.description
				? [{ name: "description", content: indexDoc.description }]
				: []),
		],
	}),
	component: () => <DocsPageLoader slug="index" />,
});
