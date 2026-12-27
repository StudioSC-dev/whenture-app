import type { MiddlewareHandler } from "hono";
import type { ApiEnv } from "../types.ts";

/**
 * `Server-Timing: app;dur=<ms>`: from the request reaching the app until the response body is
 * ready. Every middleware inside this one (auth, compression, etag) is included; compression
 * buffers the body, so a streamed body is fully produced before the clock stops.
 */
export function timing(clock: () => number): MiddlewareHandler<ApiEnv> {
  return async (c, next) => {
    const start = clock();
    await next();
    const ms = clock() - start;
    c.res.headers.set("Server-Timing", `app;dur=${ms.toFixed(2)}`);
  };
}
