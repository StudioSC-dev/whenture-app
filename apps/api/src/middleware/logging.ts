import { DrizzleQueryError } from "drizzle-orm";
import type { Context, MiddlewareHandler } from "hono";
import { matchedRoutes } from "hono/route";
import type { Logger } from "pino";
import postgres from "postgres";
import type { ApiEnv } from "../types.ts";

/** The pattern of the route that answered (`/v1/destinations/:id/month`), or null for a 404. */
function routePattern(c: Context<ApiEnv>): string | null {
  const handlers = matchedRoutes(c).filter((route) => route.method !== "ALL");
  return handlers.at(-1)?.path ?? null;
}

/**
 * An error and the errors among its causes, outermost first. A cause that is not an error is
 * followed too, since it can hold one, but it is never logged itself.
 */
function errorChain(error: Error): Error[] {
  const chain: Error[] = [];
  const seen = new Set<object>();
  let cause: unknown = error;
  while (typeof cause === "object" && cause !== null && !seen.has(cause)) {
    seen.add(cause);
    if (cause instanceof Error) chain.push(cause);
    cause = "cause" in cause ? cause.cause : undefined;
  }
  return chain;
}

/**
 * The stack frames after the whole message, so a message that holds a line shaped like a frame
 * adds none. No frames when the message is not in the stack.
 */
function framesOf(error: Error): string[] {
  const stack = error.stack ?? "";
  const at = stack.indexOf(error.message);
  if (at < 0) return [];
  return stack
    .slice(at + error.message.length)
    .split("\n")
    .slice(1)
    .filter((line) => /^\s+at /.test(line))
    .map((line) => line.trim());
}

/**
 * What a 500, the place lookup runner and a failed shutdown log about an error. The message of a
 * database error holds every bound value, such as a booking's confirmation code, and its other
 * fields can too. So when one is anywhere in the chain, each error of the chain gives only its
 * class name, its code and its stack frames.
 */
export function loggedError(error: Error): unknown {
  const chain = errorChain(error);
  const fromDatabase = chain.some(
    (e) => e instanceof DrizzleQueryError || e instanceof postgres.PostgresError,
  );
  if (!fromDatabase) return error;
  return chain.map((e) => ({
    type: e.constructor.name,
    ...("code" in e && typeof e.code === "string" ? { code: e.code } : {}),
    frames: framesOf(e),
  }));
}

/**
 * One JSON line per request: id, method, route pattern, status, duration. Never the URL, the
 * query string, headers, the token or the email. A 500 adds the error (server side only), without
 * the values a database error carries.
 */
export function requestLog(log: Logger, clock: () => number): MiddlewareHandler<ApiEnv> {
  return async (c, next) => {
    const start = clock();
    await next();
    const status = c.res.status;
    const line = {
      id: c.get("requestId"),
      method: c.req.method,
      route: routePattern(c),
      status,
      durationMs: Number((clock() - start).toFixed(2)),
    };
    if (status >= 500)
      log.error(c.error ? { ...line, err: loggedError(c.error) } : line, "request");
    else log.info(line, "request");
  };
}
