import * as m from "@evumi/i18n/messages";
import { toast } from "@evumi/ui/components/sonner";
import { QueryCache, QueryClient, MutationCache } from "@tanstack/react-query";
import { createRouter } from "@tanstack/react-router";
import { isTwoFactorRequired } from "./lib/api";
import { routeTree } from "./routeTree.gen";
export function getRouter() {
	let queryClient!: QueryClient;
	queryClient = new QueryClient({
		queryCache: new QueryCache({
			onError: (error, query) => {
				if (!isTwoFactorRequired(error)) return;
				const root = query.queryKey[0];
				if (root !== "workspace") void queryClient.invalidateQueries({ queryKey: ["workspace"] });
				if (root !== "site-access") void queryClient.invalidateQueries({ queryKey: ["site-access"] });
			},
		}),
		mutationCache: new MutationCache({
			onSuccess: (_data,_variables,_context,mutation) => { const message=mutation.meta?.successMessage; if(typeof message==='string')toast.success(message); },
			onError: error => toast.error(error instanceof Error?error.message:m.operation_failed_please_try_again_e113c7()),
		}),
		defaultOptions: { queries: { retry: 1, staleTime: 15000 } },
	});
	return createRouter({
		routeTree,
		context: { queryClient },
		scrollRestoration: true,
		defaultPreload: "intent",
		defaultPreloadStaleTime: 30_000,
	});
}
declare module "@tanstack/react-router" {
	interface Register {
		router: ReturnType<typeof getRouter>;
	}
}
