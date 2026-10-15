import {
	createRootRouteWithContext,
	HeadContent,
	Outlet,
	Scripts,
} from "@tanstack/react-router";
import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import "@evumi/ui/theme.css";
import "../styles.css";
import { SelfTracking } from "../components/self-tracking";
import { VersionFooter } from "../components/version-footer";
export const Route = createRootRouteWithContext<{ queryClient: QueryClient }>()(
	{
		head: () => ({
			meta: [
				{ charSet: "utf-8" },
				{ name: "viewport", content: "width=device-width, initial-scale=1" },
				{ title: "Evumi · 网站分析" },
				{ name: "robots", content: "noindex,nofollow" },
				{ name: "application-name", content: "Evumi" },
				{ name: "apple-mobile-web-app-title", content: "Evumi" },
			],
			links: [
				{ rel: "icon", href: "/favicon.ico?v=evumi-otter-1", sizes: "16x16 32x32 48x48 64x64" },
				{ rel: "icon", href: "/favicon-64.png?v=evumi-otter-1", type: "image/png", sizes: "64x64" },
				{ rel: "apple-touch-icon", href: "/apple-touch-icon.png?v=evumi-otter-1", sizes: "180x180" },
				{ rel: "manifest", href: "/site.webmanifest" },
			],
		}),
		component: Root,
	},
);
function Root() {
	const { queryClient } = Route.useRouteContext();
	return (
		<html lang="zh-CN" suppressHydrationWarning>
			<head>
				<HeadContent />
				<script
					dangerouslySetInnerHTML={{
						__html:
							"try{if((localStorage.getItem('evumi-theme')||localStorage.getItem('mizu-theme'))==='dark'||(!(localStorage.getItem('evumi-theme')||localStorage.getItem('mizu-theme'))&&matchMedia('(prefers-color-scheme: dark)').matches))document.documentElement.classList.add('dark')}catch(e){}",
					}}
				/>
			</head>
			<body className="flex min-h-dvh flex-col">
				<QueryClientProvider client={queryClient}>
					<div className="flex-1"><Outlet /></div>
                    <SelfTracking /><VersionFooter />
				</QueryClientProvider>
				<Scripts />
			</body>
		</html>
	);
}
