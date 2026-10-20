import { useQuery } from "@tanstack/react-query";
import type { Site, TeamRole } from "@evumi/shared";
import { api } from "./api";
export type Me = {
	isAdmin?: boolean;
	user: { id: string; name: string; email: string; image?: string | null };
	teams: { id: string; name: string; slug: string; logo?: string | null; role: TeamRole }[];
	sites: Site[];
};
export function useWorkspace(userId: string) {
	return useQuery({
		queryKey: ["workspace", userId],
		queryFn: () => api<Omit<Me, "user">>("/api/workspace"),
		retry: false,
	});
}
