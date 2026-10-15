import { useQuery } from "@tanstack/react-query";
import type { Site, TeamRole } from "@evumi/shared";
import { api } from "./api";
export type Me = {
	user: { id: string; name: string; email: string };
	teams: { id: string; name: string; role: TeamRole }[];
	sites: Site[];
};
export function useWorkspace(userId: string) {
	return useQuery({
		queryKey: ["workspace", userId],
		queryFn: () => api<Omit<Me, "user">>("/api/workspace"),
		retry: false,
	});
}
