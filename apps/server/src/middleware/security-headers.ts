import { Elysia } from "elysia";
import { fastPathname } from "../constants";

export type SecurityHeadersOptions = {
  /** Returns true only when `slug` resolves to an active named share link with `allowEmbed === true`. */
  canEmbedShareSlug?: (slug: string) => boolean;
};

/** Baseline defensive response headers. Route-specific headers (such as X-Frame-Options) take precedence. */
export function securityHeaders(appUrl: string, options?: SecurityHeadersOptions) {
  const https = appUrl.startsWith("https://");
  const canEmbed = options?.canEmbedShareSlug;
  return new Elysia({ name: "evumi-security-headers" })
    .onRequest(({ request, set }) => {
      set.headers["x-content-type-options"] = "nosniff";
      set.headers["referrer-policy"] = "strict-origin-when-cross-origin";
      let allowIframeEmbed = false;
      if (canEmbed && request.url.includes("embed=true")) {
        const pathname = fastPathname(request.url);
        if (pathname.startsWith("/share/")) {
          try {
            const url = new URL(request.url);
            if (url.searchParams.get("embed") === "true") {
              const match = /^\/share\/([a-zA-Z0-9_-]{1,100})\/?$/.exec(
                url.pathname,
              );
              if (match && canEmbed(match[1]!)) {
                allowIframeEmbed = true;
              }
            }
          } catch {}
        }
      }
      if (allowIframeEmbed) {
        if (!set.headers["content-security-policy"])
          set.headers["content-security-policy"] = "frame-ancestors *";
      } else {
        if (!set.headers["x-frame-options"])
          set.headers["x-frame-options"] = "SAMEORIGIN";
        if (!set.headers["content-security-policy"])
          set.headers["content-security-policy"] = "frame-ancestors 'self'";
      }
      if (https)
        set.headers["strict-transport-security"] =
          "max-age=31536000; includeSubDomains";
    })
    .as("global");
}
