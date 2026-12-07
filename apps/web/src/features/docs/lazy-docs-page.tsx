import { lazy, Suspense } from "react";
import { Skeleton } from "@evumi/ui/components/skeleton";

const LazyDocsPage = lazy(() =>
	import("./docs-page").then((mod) => ({ default: mod.DocsPage })),
);

export function DocsPageLoader({ slug }: { slug: string }) {
	return (
		<Suspense
			fallback={
				<div lang="en" className="docs-shell">
					<div className="docs-header" />
					<div className="docs-layout">
						<div className="docs-sidebar">
							<Skeleton className="h-96 w-full" />
						</div>
						<main id="main" className="docs-main space-y-4">
							<Skeleton className="h-8 w-64" />
							<Skeleton className="h-4 w-full" />
							<Skeleton className="h-64 w-full" />
						</main>
					</div>
				</div>
			}
		>
			<LazyDocsPage slug={slug} />
		</Suspense>
	);
}
