import type { MiddlewareHandler } from "hono";
import { compress } from "hono/compress";
import type { ApiEnv } from "../types.ts";

/** "Over 1 KB": Hono compresses at or above its threshold, so 1,025 bytes is the first. */
const THRESHOLD_BYTES = 1025;

/**
 * gzip or deflate for responses over 1 KB. Hono's `compress` decides by `Content-Length`, which
 * a JSON response does not carry, so the body is buffered first and its length set.
 */
export function compression(): MiddlewareHandler<ApiEnv> {
  const inner = compress({ threshold: THRESHOLD_BYTES });
  return (c, next) =>
    inner(c, async () => {
      await next();
      const res = c.res;
      if (!res.body || res.headers.has("Content-Length") || res.headers.has("Content-Encoding")) {
        return;
      }
      const body = await res.arrayBuffer();
      c.res = new Response(body, res);
      c.res.headers.set("Content-Length", String(body.byteLength));
    });
}
