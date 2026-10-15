import { Elysia } from "elysia";
import { eventHeaders, isEventPath } from "../constants";

const managementMethods = ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"];
const managementHeaders = ["content-type", "authorization"];

function validPreflight(
  request: Request,
  methods: readonly string[],
  headers: readonly string[],
) {
  const method = request.headers.get("access-control-request-method");
  if (method && !methods.includes(method)) return false;
  const requested = request.headers.get("access-control-request-headers");
  return (
    !requested ||
    requested
      .split(",")
      .every((header) => headers.includes(header.trim().toLowerCase()))
  );
}

/** Event collection is public and credential-free. All other API origins are exact matches. */
export function corsPolicy(appUrl: string) {
  const allowedOrigin = new URL(appUrl).origin;
  return new Elysia({ name: "evumi-cors", aot: false })
    .onRequest(({ request, set }) => {
      const path = new URL(request.url).pathname;
      if (isEventPath(path)) {
        if (
          request.method === "OPTIONS" &&
          !validPreflight(request, ["POST", "OPTIONS"], ["content-type"])
        ) {
          return new Response("Unsupported event preflight", { status: 403 });
        }
        Object.assign(set.headers, eventHeaders);
        if (request.method === "OPTIONS")
          return new Response(null, { status: 204 });
        return;
      }
      if (!path.startsWith("/api/")) return;

      const origin = request.headers.get("origin");
      // Reject foreign API origins before authentication or parsing upload bodies.
      // Requests without Origin (CLI, SSR, server integrations) still authenticate normally.
      if (origin && origin !== allowedOrigin)
        return new Response("Forbidden origin", { status: 403 });
      if (!origin) return;
      if (
        request.method === "OPTIONS" &&
        !validPreflight(request, managementMethods, managementHeaders)
      ) {
        return new Response("Unsupported API preflight", { status: 403 });
      }
      set.headers["access-control-allow-origin"] = allowedOrigin;
      set.headers["access-control-allow-credentials"] = "true";
      set.headers["access-control-allow-methods"] =
        managementMethods.join(", ");
      set.headers["access-control-allow-headers"] =
        managementHeaders.join(", ");
      set.headers["access-control-expose-headers"] =
        "X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset, Retry-After";
      set.headers.vary = "Origin";
      if (request.method === "OPTIONS") {
        set.headers.vary =
          "Origin, Access-Control-Request-Method, Access-Control-Request-Headers";
        set.headers["access-control-max-age"] = "600";
        return new Response(null, { status: 204 });
      }
    })
    .as("global");
}
