import { AUTH_CLIENT_IP_HEADER } from "@evumi/auth/server";
import { peerAddress } from "./identity";
import { trustedProxiesFromEnv } from "./trusted-proxies";
import type { ServerServices } from "./index";

/** Every HTTP entry into Better Auth must derive its rate-limit key from the original request. */
export function trustedAuthHeaders(
  request: Request,
  { config, getPeer }: Pick<ServerServices, "config" | "getPeer">,
) {
  const headers = new Headers(request.headers);
  headers.delete(AUTH_CLIENT_IP_HEADER);
  const ip = peerAddress(request, getPeer(request), config.trustProxy, trustedProxiesFromEnv());
  if (ip !== "unknown") headers.set(AUTH_CLIENT_IP_HEADER, ip);
  return headers;
}
