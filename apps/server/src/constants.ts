export const API_PREFIX = "/api";
export const eventHeaders = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "POST, OPTIONS",
  "access-control-allow-headers": "Content-Type",
  "cache-control": "no-store",
  "access-control-expose-headers": "X-Plausible-Dropped, Retry-After",
};

export function isEventPath(path: string) {
  return path === "/api/event" || path === "/api/event/";
}
