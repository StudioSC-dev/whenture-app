import { API_NAVIGATION_DENYLIST } from "@whenture/config/api-paths";

/** Keeps the attempt cookie small. Counted percent-encoded, with the query and the fragment. */
export const MAX_RETURN_PATH = 1_024;

/**
 * `value` as a path on `appOrigin` that a redirect may go to, percent-encoded, or `/` for anything
 * else: another origin, a path the API owns (`isApiPath`, here as the browser would send it), one
 * that is too long, or one that starts with two slashes once its dots are resolved, which a
 * browser reads as another host. The parser reads `value` as a browser would, so a backslash counts
 * as a slash. It also drops tabs and newlines, which no page's own address holds, so a path with
 * one is refused before that.
 */
export function safeReturnPath(value: string | undefined, appOrigin: string): string {
  if (value === undefined || !value.startsWith("/") || /[\t\n\r]/.test(value)) return "/";
  const url = URL.parse(value, appOrigin);
  if (url === null || url.origin !== appOrigin || url.pathname.startsWith("//")) return "/";
  if (API_NAVIGATION_DENYLIST.test(url.pathname + url.search)) return "/";
  const path = url.pathname + url.search + url.hash;
  return path.length > MAX_RETURN_PATH ? "/" : path;
}

/** Why a sign-in failed, as the web app reads it from the URL. */
export type SignInFailure = "cancelled" | "expired" | "failed" | "unavailable" | "unknown_user";

const FAILURE_PARAM = "sign_in_error";

/** `path` with `sign_in_error` added. The rest of the query stays exactly as it was. */
export function withFailure(path: string, appOrigin: string, failure: SignInFailure): string {
  const url = new URL(path, appOrigin);
  const others = url.search
    .slice(1)
    .split("&")
    .filter((part) => part !== "" && !part.startsWith(`${FAILURE_PARAM}=`));
  url.search = [...others, `${FAILURE_PARAM}=${failure}`].join("&");
  return url.pathname + url.search + url.hash;
}
