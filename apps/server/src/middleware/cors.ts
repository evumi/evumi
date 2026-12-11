import { Elysia } from "elysia";
import { eventHeaders, isEventPath, isPaymentAttributionPath, isPaymentWebhookPath } from "../constants";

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
  const mcpOrigins = [allowedOrigin, ...(process.env.MCP_ALLOWED_ORIGINS || '').split(',').filter(Boolean).map(raw => {
    const value = raw.trim(), url = new URL(value);
    if (url.origin !== value || !['https:', 'http:'].includes(url.protocol) || url.protocol === 'http:' && !['localhost','127.0.0.1','[::1]'].includes(url.hostname)) throw new Error('MCP_ALLOWED_ORIGINS must contain exact HTTPS origins (loopback HTTP allowed)');
    return value;
  })];
  return new Elysia({ name: "evumi-cors", aot: false })
    .onRequest(({ request, set }) => {
      const path = new URL(request.url).pathname;
      const mcp = path === '/api/mcp' || path === '/api/mcp/';
      const discovery = path.startsWith('/.well-known/oauth-') || path.startsWith('/api/auth/.well-known/');
      const tokenEndpoint = ['/api/auth/oauth2/token','/api/auth/oauth2/register','/api/auth/oauth2/revoke'].includes(path);
      if (mcp || discovery || tokenEndpoint) {
        const origin = request.headers.get('origin');
        if (mcp && origin && !mcpOrigins.includes(origin)) return new Response('Forbidden MCP origin',{status:403});
        if (tokenEndpoint && origin && origin !== allowedOrigin && request.headers.has('cookie')) return new Response('Cross-origin cookies are not accepted',{status:403});
        const methods = discovery ? ['GET','OPTIONS'] : mcp ? ['GET','POST','DELETE','OPTIONS'] : ['POST','OPTIONS'];
        const headers = ['content-type','authorization','accept','mcp-protocol-version','mcp-session-id','mcp-method','mcp-name'];
        if(request.method==='OPTIONS' && !validPreflight(request,methods,headers)) return new Response('Unsupported preflight',{status:403});
        Object.assign(set.headers,{'access-control-allow-origin':mcp ? (origin || allowedOrigin) : '*','access-control-allow-methods':methods.join(', '),'access-control-allow-headers':headers.join(', '),'access-control-expose-headers':'WWW-Authenticate, MCP-Session-Id, Retry-After','cache-control':'no-store',vary:'Origin'});
        if(request.method==='OPTIONS') return new Response(null,{status:204});
        return;
      }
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
      if (isPaymentAttributionPath(path)) {
        // A site's own pages ask for a token, as they send events: any origin, never credentials.
        if (
          request.method === "OPTIONS" &&
          !validPreflight(request, ["POST", "OPTIONS"], ["content-type"])
        ) {
          return new Response("Unsupported preflight", { status: 403 });
        }
        Object.assign(set.headers, eventHeaders);
        if (request.method === "OPTIONS")
          return new Response(null, { status: 204 });
        return;
      }
      if (isPaymentWebhookPath(path)) {
        // A provider's server calls this and proves itself with a signature. A browser has no
        // business here: no CORS or credentials header is ever set, and an Origin is refused.
        if (request.headers.has("origin") || request.method === "OPTIONS")
          return new Response("Forbidden origin", { status: 403 });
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
