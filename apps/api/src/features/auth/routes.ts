import type { SignInResult, SignInStart } from "@whenture/ports";
import { type Context, Hono, type MiddlewareHandler } from "hono";
import type { ApiEnv, AppDeps, BrowserSignIn } from "../../types.ts";
import {
  attemptCookie,
  clearAttemptCookie,
  clearSessionCookie,
  sessionCookie,
  setAttemptCookie,
  setSessionCookie,
} from "./cookies.ts";
import { requireAppOrigin } from "./origin.ts";
import { type SignInFailure, safeReturnPath, withFailure } from "./return-path.ts";
import { createSession, endSession } from "./session.ts";

/** Where the sign-in service sends the browser back to, under the app's origin. */
export const CALLBACK_PATH = "/v1/auth/callback";

type Ctx = Context<ApiEnv>;

/** On every answer, errors included: set on the final response, after `onError` made its own. */
const policyHeaders: MiddlewareHandler<ApiEnv> = async (c, next) => {
  await next();
  c.res.headers.set("Cache-Control", "no-store");
  c.res.headers.set("Referrer-Policy", "no-referrer");
};

/** Hono answers HEAD by running the GET handler, which here would start or finish a sign-in. */
const noHead: MiddlewareHandler<ApiEnv> = async (c, next) => {
  if (c.req.method === "HEAD") return c.body(null, 405, { Allow: "GET" });
  return await next();
};

/**
 * Browser sign-in, cloud profile only: to the sign-in service and back, then our own session in a
 * cookie. Mounted before the `/v1` sign-in check. They are page loads rather than API calls, so
 * they stay out of the OpenAPI document, and a failed one goes back to the app with
 * `sign_in_error`, never to an error page. Redirects are built from `appOrigin`, never from the
 * `Host` header.
 */
export function signInRouter(
  deps: Pick<AppDeps, "db" | "log">,
  browser: BrowserSignIn,
): Hono<ApiEnv> {
  const { service, appOrigin } = browser;
  const router = new Hono<ApiEnv>();
  router.use("/v1/auth/*", policyHeaders);

  /** To a path on our own origin; `path` came out of `safeReturnPath`. */
  const toApp = (c: Ctx, path: string) => c.redirect(`${appOrigin}${path}`, 303);
  /** Logs why, in fixed words only: `reason` is the adapter's, or one of ours. */
  const failed = (c: Ctx, path: string, failure: SignInFailure, reason?: string) => {
    deps.log.info({ outcome: failure, reason }, "sign-in ended without a session");
    clearAttemptCookie(c);
    return toApp(c, withFailure(path, appOrigin, failure));
  };

  router.get("/v1/auth/sign-in", noHead, async (c) => {
    const returnTo = safeReturnPath(c.req.query("return_to"), appOrigin);
    const start = await service
      .start()
      .catch((): SignInStart => ({ kind: "unavailable", reason: "exception" }));
    if (start.kind === "unavailable") return failed(c, returnTo, "unavailable", start.reason);
    setAttemptCookie(c, { ...start.attempt, returnTo });
    return c.redirect(start.url, 303);
  });

  router.get(CALLBACK_PATH, noHead, async (c) => {
    const attempt = attemptCookie(c);
    // Checked again: the cookie is the browser's, so it can hold anything.
    const returnTo = safeReturnPath(attempt?.returnTo, appOrigin);
    const params = new URL(c.req.url).searchParams;
    const states = params.getAll("state");
    if (attempt === undefined || states.length !== 1 || states[0] !== attempt.state) {
      return failed(c, returnTo, "expired");
    }

    const { state, nonce, verifier } = attempt;
    const result = await service
      .finish(params, { state, nonce, verifier })
      .catch((): SignInResult => ({ kind: "unavailable", reason: "exception" }));
    if (result.kind === "cancelled") return failed(c, returnTo, "cancelled");
    if (result.kind === "rejected") return failed(c, returnTo, "failed", result.reason);
    if (result.kind === "unavailable") return failed(c, returnTo, "unavailable", result.reason);

    let session: string | null;
    try {
      session = await createSession(deps.db, result, sessionCookie(c));
    } catch {
      return failed(c, returnTo, "unavailable", "database");
    }
    if (session === null) return failed(c, returnTo, "unknown_user");
    clearAttemptCookie(c);
    setSessionCookie(c, session);
    return toApp(c, returnTo);
  });

  // No `Idempotency-Key`: signing out twice is the same as once.
  router.post("/v1/auth/sign-out", async (c) => {
    requireAppOrigin(c, appOrigin);
    const session = sessionCookie(c);
    if (session !== undefined) await endSession(deps.db, session);
    clearSessionCookie(c);
    return c.body(null, 204);
  });

  return router;
}
