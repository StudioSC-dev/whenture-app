/**
 * The paths the API owns when it shares one origin with the web app (the cloud build): `/v1`,
 * everything under it, and the OpenAPI document. A request for one is the API's route or the
 * API's 404 problem, never a file or the app shell. This is the one definition both sides use:
 * the API (`isApiPath`, on the path its router sees) and the cloud web build's service worker
 * (`API_NAVIGATION_DENYLIST`, on the URL as the browser sends it).
 */

/** The API's prefix: `/v1` itself and every path under `/v1/`. */
export const API_PREFIX = "/v1";

/** Where the API serves its own OpenAPI document (when the process serves one at all). */
export const OPENAPI_PATH = "/openapi.json";

/**
 * For a path as the API's router sees it: percent-decoded, except that an encoded `/`, `?` or
 * other reserved character stays encoded (`decodeURI`), so `/v%31` arrives as `/v1` but
 * `/v1%2Fx` stays as it is and is not under `/v1/`.
 */
export function isApiPath(path: string): boolean {
  return path === API_PREFIX || path.startsWith(`${API_PREFIX}/`) || path === OPENAPI_PATH;
}

/** One character of a path, as itself or percent-encoded with either case of hex digit. */
function charPattern(char: string): string {
  if (char === "/") return "\\/";
  const hex = char.charCodeAt(0).toString(16).padStart(2, "0");
  const encoded = [...hex].map((d) => (/[a-f]/.test(d) ? `[${d}${d.toUpperCase()}]` : d)).join("");
  const literal = char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return `(?:${literal}|%${encoded})`;
}

/** A path matched character by character, each character as itself or percent-encoded. */
function pathPattern(path: string): string {
  return [...path].map(charPattern).join("");
}

/**
 * The API's paths as the service worker sees a navigation: Workbox tests the pathname plus the
 * query string, still percent-encoded. It matches exactly the URLs whose decoded path `isApiPath`
 * accepts: `/v1`, anything under `/v1/` and `/openapi.json`, each with any query, and with any of
 * their characters other than `/` percent-encoded (`/v%31`, `/openapi%2Ejson`). An encoded `/`
 * stays encoded on the server, so `/v1%2Fx` is not an API path on either side.
 */
export const API_NAVIGATION_DENYLIST: RegExp = new RegExp(
  `^(?:${pathPattern(API_PREFIX)}(?:[/?]|$)|${pathPattern(OPENAPI_PATH)}(?:\\?|$))`,
);
