import type { RouteHandler } from "@hono/zod-openapi";
import type { ApiEnv, AppDeps } from "../../types.ts";
import type { monthRoute, yearRoute } from "./routes.ts";
import { getMonth, getYear } from "./service.ts";

/** Both views change at most with each scrape or nightly run; the ETag catches the rest. */
const CACHE_CONTROL = "private, max-age=300";

/** Thin handlers: the route schema has validated the input; the service does the work. */
export function pricesHandlers(deps: AppDeps): {
  year: RouteHandler<typeof yearRoute, ApiEnv>;
  month: RouteHandler<typeof monthRoute, ApiEnv>;
} {
  return {
    year: async (c) => {
      const query = c.req.valid("query");
      const body = await getYear(deps, {
        from: query.from,
        local: query.local,
        requestId: c.get("requestId"),
      });
      c.header("Cache-Control", CACHE_CONTROL);
      return c.json(body, 200);
    },
    month: async (c) => {
      const { destinationId } = c.req.valid("param");
      const query = c.req.valid("query");
      const body = await getMonth(deps, { destinationId, ...query });
      c.header("Cache-Control", CACHE_CONTROL);
      return c.json(body, 200);
    },
  };
}
