import {NuqsAdapter} from "nuqs/adapters/tanstack-router";
import {DataTableProvider} from "@evumi/data-table";
import * as m from "@evumi/i18n/messages";
import { getLocale } from "@evumi/i18n";
import { useEffect } from "react";
import { Toaster, toast } from "@evumi/ui/components/sonner";
import {
	createRootRouteWithContext,
	HeadContent,
	Outlet,
	Scripts,
	useRouter,
} from "@tanstack/react-router";
import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import "@evumi/ui/theme.css";
import "../styles.css";
import { SelfTracking } from "../components/self-tracking";
import { VersionFooter } from "../components/version-footer";
import {
	OG_IMAGE_ALT,
	OG_IMAGE_HEIGHT,
	OG_IMAGE_WIDTH,
	ogImageUrl,
} from "../lib/route-meta";
import { isShareEmbedLocation, PRE_PAINT_THEME_SCRIPT } from "../lib/pre-paint-theme";
export const Route = createRootRouteWithContext<{ queryClient: QueryClient }>()(
	{
		head: () => {
			const title = m.evumi_web_analytics_d569e4();
			const description = m.report_hero_description();
			const image = ogImageUrl();
			return {
				meta: [
					{ charSet: "utf-8" },
					{ name: "viewport", content: "width=device-width, initial-scale=1" },
					{ title },
					{ name: "description", content: description },
					{ name: "application-name", content: "Evumi" },
					{ name: "apple-mobile-web-app-title", content: "Evumi" },
					{ property: "og:type", content: "website" },
					{ property: "og:site_name", content: "Evumi" },
					{ property: "og:title", content: title },
					{ property: "og:description", content: description },
					{ property: "og:image", content: image },
					{ property: "og:image:type", content: "image/png" },
					{ property: "og:image:width", content: OG_IMAGE_WIDTH },
					{ property: "og:image:height", content: OG_IMAGE_HEIGHT },
					{ property: "og:image:alt", content: OG_IMAGE_ALT },
					{ name: "twitter:card", content: "summary_large_image" },
					{ name: "twitter:title", content: title },
					{ name: "twitter:description", content: description },
					{ name: "twitter:image", content: image },
				],
				links: [
					{ rel: "icon", href: "/favicon.ico?v=evumi-otter-1", sizes: "16x16 32x32 48x48 64x64" },
					{ rel: "icon", href: "/favicon-64.png?v=evumi-otter-1", type: "image/png", sizes: "64x64" },
					{ rel: "apple-touch-icon", href: "/apple-touch-icon.png?v=evumi-otter-1", sizes: "180x180" },
					{ rel: "manifest", href: "/site.webmanifest" },
				],
			};
		},
		component: Root,
	},
);
function Root() {
	const router = useRouter();
	useEffect(() => {
		try {
			const message = sessionStorage.getItem("evumi-action-success");
			if (message) {
				sessionStorage.removeItem("evumi-action-success");
				toast.success(message);
			}
		} catch {}
	}, []);
	useEffect(() => {
		const syncEmbedMarker = () => {
			if (!isShareEmbedLocation(window.location.pathname, window.location.search)) {
				document.documentElement.removeAttribute("data-evumi-embed");
			}
		};
		syncEmbedMarker();
		return router.subscribe("onResolved", syncEmbedMarker);
	}, [router]);
	const { queryClient } = Route.useRouteContext();
	return (
		<html lang={getLocale()} suppressHydrationWarning>
			<head>
				<HeadContent />
				<script
					dangerouslySetInnerHTML={{
						__html: PRE_PAINT_THEME_SCRIPT,
					}}
				/>
			</head>
			<body className="flex min-h-dvh flex-col">
				<QueryClientProvider client={queryClient}><NuqsAdapter><DataTableProvider locale={getLocale()==='en'?'en':'zh'}>
					<div className="flex-1"><Outlet /></div>
                    <SelfTracking /><VersionFooter /><Toaster />
				</DataTableProvider></NuqsAdapter></QueryClientProvider>
				<Scripts />
			</body>
		</html>
	);
}
