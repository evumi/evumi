import { useQuery } from "@tanstack/react-query";
import type { Site, TeamRole } from "@evumi/shared";
import { api } from "./api";
export type Me = {
	isAdmin?: boolean;
	user: { id: string; name: string; email: string; image?: string | null };
	teams: {
		id: string; name: string; slug: string; logo?: string | null; role: TeamRole;
		/** The team requires two-factor authentication of every member. */
		twoFactorRequired?: boolean;
		/** The requirement refuses this account until it enables two-factor authentication. */
		locked?: boolean;
	}[];
	sites: Site[];
};
export function useWorkspace(userId: string) {
	return useQuery({
		queryKey: ["workspace", userId],
		queryFn: () => api<Omit<Me, "user">>("/api/workspace"),
		staleTime: 60_000,
		retry: false,
	});
}
