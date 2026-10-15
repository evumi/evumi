import { Elysia } from "elysia";
import type { ServerServices } from "../services";
export function authModule({ auth, config }: ServerServices) {
  return new Elysia({ name: "evumi-auth", aot: false })
    .get("/public-config", () => ({ allowSignup: config.allowSignup }))
    .all("/auth/*", ({ request }) => auth.handler(request), {
      parse: () => ({}),
    });
}
