import type { Context } from "hono";
import { ProblemError } from "../../problem.ts";

/**
 * Refuses a request whose `Origin` is not exactly the app's own: 403 `forbidden`. Browsers add the
 * header to every write and pages cannot change it, so another site (a sibling subdomain, which
 * `SameSite` lets through, included) cannot use a traveler's cookie.
 */
export function requireAppOrigin(c: Context, appOrigin: string): void {
  if (c.req.header("Origin") !== appOrigin) throw new ProblemError("forbidden");
}
