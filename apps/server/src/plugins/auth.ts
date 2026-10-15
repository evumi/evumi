import { Elysia } from "elysia";
import { HttpError } from "@evumi/shared";
import type { createAuth } from "@evumi/auth/server";
/** Apply auth: true only to session-protected routes. Public APIs use their own Bearer keys. */
export function authPlugin(auth: ReturnType<typeof createAuth>) {
  return new Elysia({ name: "evumi-session-auth", aot: false }).macro({
    optionalAuth: {
      async resolve({ request, set }) {
        set.headers["cache-control"] = "private, no-store";
        const session = await auth.api.getSession({ headers: request.headers });
        return { readerId: session?.user.id ?? null };
      },
    },
    auth: {
      async resolve({ request, set }) {
        set.headers["cache-control"] = "private, no-store";
        const session = await auth.api.getSession({ headers: request.headers });
        if (!session) throw new HttpError(401, "Please sign in");
        return { user: session.user };
      },
    },
  });
}
