import { createFileRoute, notFound, redirect } from "@tanstack/react-router";
import { findDocMeta } from "../features/docs/manifest";
import { DocsPageLoader } from "../features/docs/lazy-docs-page";

export const Route = createFileRoute("/docs/$")({
	beforeLoad: ({ params }) => {
		if (params._splat === "index") throw redirect({ to: "/docs" });
		if (!findDocMeta(params._splat || "")) throw notFound();
	},
	head: ({ params }) => {
		const doc = findDocMeta(params._splat || "");
		return {
			meta: [
				{ title: `${doc?.title || "Not found"} · Evumi docs` },
				...(doc?.description
					? [{ name: "description", content: doc.description }]
					: []),
			],
		};
	},
	component: DocsArticleRoute,
});

function DocsArticleRoute() {
	const { _splat } = Route.useParams();
	return <DocsPageLoader key={_splat} slug={_splat!} />;
}
