import { schema } from "@whenture/db";
import { IdentityError } from "@whenture/ports";
import { eq } from "drizzle-orm";
import type { MiddlewareHandler } from "hono";
import { sessionCookie } from "../features/auth/cookies.ts";
import { requireAppOrigin } from "../features/auth/origin.ts";
import { liveIdentity, sessionUser } from "../features/auth/session.ts";
import { ProblemError } from "../problem.ts";
import type { ApiEnv, AppDeps, BrowserSignIn } from "../types.ts";

/** RFC 6750 `Bearer <b64token>`; the scheme name is case-insensitive. */
const BEARER = /^Bearer +([A-Za-z0-9\-._~+/]+=*)$/i;

const unauthenticated = () =>
  new ProblemError("unauthenticated", { headers: { "WWW-Authenticate": "Bearer" } });

/** `(issuer, subject)` to `app_user.id`, only for a user that is not deleted. One index read. */
async function findUserId(db: AppDeps["db"], issuer: string, subject: string) {
  const [row] = await db
    .select({ id: schema.appUser.id })
    .from(schema.userIdentity)
    .innerJoin(schema.appUser, eq(schema.appUser.id, schema.userIdentity.userId))
    .where(liveIdentity(issuer, subject))
    .limit(1);
  return row?.id;
}

/**
 * The bearer's user. No or bad token: 401 `unauthenticated`. A valid token for no user, or a
 * deleted one: 403 `unknown_user`. A failure that is not an `IdentityError` (the JWKS cannot be
 * read, say) is a 500.
 */
async function bearerUser(
  deps: Pick<AppDeps, "db" | "identity">,
  header: string | undefined,
): Promise<string> {
  const token = BEARER.exec(header ?? "")?.[1];
  if (token === undefined) throw unauthenticated();
  let issuer: string;
  let subject: string;
  try {
    ({ issuer, subject } = await deps.identity.verify(token));
  } catch (error) {
    if (error instanceof IdentityError) throw unauthenticated();
    throw error;
  }
  const userId = await findUserId(deps.db, issuer, subject);
  if (userId === undefined) throw new ProblemError("unknown_user");
  return userId;
}

/** Methods that change nothing, so a cookie may carry them from any page. */
const SAFE_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * Sets the request's user. An `Authorization` header, even a bad one, is the only credential
 * looked at. Without one, `browser` (cloud only) lets the session cookie count: a write must come
 * from the app's own origin, checked before any query, and a cookie that is no live session is
 * 401. The answer never clears the cookie, because a late 401 could erase a newer sign-in.
 *
 * A cache does not know that a cookie decides the answer, as it does for an `Authorization` header,
 * so an answer to a cookie's traveler that says nothing about caching must not be stored at all.
 */
export function auth(
  deps: Pick<AppDeps, "db" | "identity">,
  browser?: BrowserSignIn,
): MiddlewareHandler<ApiEnv> {
  return async (c, next) => {
    const header = c.req.header("Authorization");
    const cookie = browser === undefined || header !== undefined ? undefined : sessionCookie(c);
    if (browser === undefined || cookie === undefined) {
      c.set("userId", await bearerUser(deps, header));
    } else {
      if (!SAFE_METHODS.has(c.req.method)) requireAppOrigin(c, browser.appOrigin);
      const userId = await sessionUser(deps.db, cookie);
      if (userId === undefined) throw unauthenticated();
      c.set("userId", userId);
      await next();
      const { headers } = c.res;
      if (!headers.has("Cache-Control")) headers.set("Cache-Control", "private, no-store");
      return;
    }
    await next();
  };
}
