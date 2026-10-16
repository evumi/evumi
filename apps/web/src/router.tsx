import * as m from "@evumi/i18n/messages";
import { toast } from "@evumi/ui/components/sonner";
import { QueryClient, MutationCache } from "@tanstack/react-query";
import { createRouter } from "@tanstack/react-router";
import { routeTree } from "./routeTree.gen";
export function getRouter() {
	const queryClient = new QueryClient({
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
	});
}
declare module "@tanstack/react-router" {
	interface Register {
		router: ReturnType<typeof getRouter>;
	}
}
