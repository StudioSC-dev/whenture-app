import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serveStatic } from "@hono/node-server/serve-static";
import { isApiPath, OPENAPI_PATH } from "@whenture/config/api-paths";
import type { Context, MiddlewareHandler, NotFoundHandler } from "hono";
import { notFound } from "../middleware/errors.ts";
import type { ApiEnv } from "../types.ts";

/** `index.html` and every file that is not content-hashed: the browser revalidates each time. */
export const REVALIDATE = "no-cache";
/** Vite's content-hashed build output under `/assets/`: a new build gets new names. */
export const IMMUTABLE = "public, max-age=31536000, immutable";

/**
 * `/v1`, everything under it and the OpenAPI document path belong to the API, never to the web
 * app: a request for one is the API's route or the API's 404 problem, never a file or the shell.
 * The paths are defined once in `@whenture/config/api-paths`, which the cloud web build's service
 * worker uses too, and checked here on the path the router sees (`c.req.path`).
 */
export { isApiPath, OPENAPI_PATH };

const isAssetPath = (path: string) => path.startsWith("/assets/");

/**
 * Serves the built web app from `root`: files as they are, hashed assets with a year-long cache,
 * everything else revalidated. API paths (`/v1` and the OpenAPI document) pass through untouched.
 */
export function webStatic(root: string): MiddlewareHandler<ApiEnv> {
  const served = new WeakSet<Context>();
  const files = serveStatic<ApiEnv>({
    root,
    onFound: (_path, c) => {
      served.add(c);
    },
  });
  return async (c, next) => {
    if (isApiPath(c.req.path)) return next();
    const res = await files(c, next);
    if (res && served.has(c)) {
      res.headers.set("Cache-Control", isAssetPath(c.req.path) ? IMMUTABLE : REVALIDATE);
    }
    return res;
  };
}

/**
 * The not-found handler when the web app is served: any other GET or HEAD outside the API paths
 * and `/assets/` is a client-side route, so it gets `index.html` (revalidated each time). API paths
 * (`/v1` and the OpenAPI document) keep the API's 404 problem response. `index.html` is read once,
 * at startup.
 */
export function webFallback(root: string): NotFoundHandler<ApiEnv> {
  const html = readFileSync(join(root, "index.html"));
  return (c) => {
    const path = c.req.path;
    const method = c.req.method;
    if (isApiPath(path) || isAssetPath(path) || (method !== "GET" && method !== "HEAD")) {
      return notFound(c);
    }
    return new Response(method === "HEAD" ? null : html, {
      status: 200,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Length": String(html.byteLength),
        "Cache-Control": REVALIDATE,
      },
    });
  };
}
