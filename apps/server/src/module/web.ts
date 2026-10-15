import { Elysia } from "elysia";
import { resolve, extname } from "node:path";
/** Register last: static files and TanStack SSR must never consume API routes. */
export async function webModule() {
  const dist = resolve("apps/web/dist/client");
  const serverEntry = resolve("apps/web/dist/server/server.js");
  const ssr = (await Bun.file(serverEntry).exists())
    ? (await import(serverEntry)).default
    : null;
  return new Elysia({ name: "evumi-web", aot: false }).get(
    "/*",
    async ({ request }) => {
      const url = new URL(request.url);
      let pathname: string;
      try {
        pathname = decodeURIComponent(url.pathname);
      } catch {
        return new Response("Bad request", { status: 400 });
      }
      if (pathname.startsWith("/api/"))
        return new Response("Not found", { status: 404 });
      const file = resolve(dist, `.${pathname}`);
      if (
        file.startsWith(`${dist}/`) &&
        extname(file) &&
        (await Bun.file(file).exists())
      ) {
        return new Response(Bun.file(file), {
          headers: {
            "cache-control": pathname.startsWith("/assets/")
              ? "public, max-age=31536000, immutable"
              : "no-cache",
          },
        });
      }
      if (ssr) return ssr.fetch(request);
      return new Response(
        "Evumi API is running. Start the web development server on port 3000, or run bun run build.",
        { headers: { "content-type": "text/plain; charset=utf-8" } },
      );
    },
  );
}
