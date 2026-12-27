import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { FEATURE_FLAGS, type FeatureFlag, type FeatureRoutes } from "../src/features/flags.ts";
import type { ApiEnv } from "../src/types.ts";

/** The test-only route behind a flag, e.g. `/v1/test-features/comments`. */
export const testFeaturePath = (flag: FeatureFlag) => `/v1/test-features/${flag}`;

/** One test-only router per flag, with one documented `GET` route each. */
export const testFeatureRoutes: FeatureRoutes = Object.fromEntries(
  FEATURE_FLAGS.map((flag) => [
    flag,
    () => {
      const router = new OpenAPIHono<ApiEnv>();
      const route = createRoute({
        method: "get",
        path: testFeaturePath(flag),
        summary: `Test-only route behind the ${flag} flag`,
        responses: {
          200: {
            description: "The flag this route belongs to",
            content: { "application/json": { schema: z.object({ flag: z.string() }) } },
          },
        },
      });
      router.openapi(route, (c) => c.json({ flag }, 200));
      return router;
    },
  ]),
);
