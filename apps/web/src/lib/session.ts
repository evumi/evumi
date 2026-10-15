import { useQuery } from "@tanstack/react-query";
import type { Site, TeamRole } from "@evumi/shared";
import { api } from "./api";
export type Me = {
	user: { id: string; name: string; email: string };
	teams: { id: string; name: string; role: TeamRole }[];
	sites: Site[];
};
export function useMe() {
	return useQuery({
		queryKey: ["me"],
		queryFn: () => api<Me>("/api/me"),
		retry: false,
	});
}
