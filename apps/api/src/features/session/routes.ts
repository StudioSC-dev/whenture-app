import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { Problem as ProblemSchema } from "@whenture/contracts";
import type { ApiEnv } from "../../types.ts";
import { bearerAuth } from "../prices/routes.ts";

const Problem = ProblemSchema.meta({}).openapi("Problem");
const MeResponse = z.object({ userId: z.uuid() }).openapi("MeResponse");

const problem = (description: string) => ({
  description,
  content: { "application/problem+json": { schema: Problem } },
});

export const meRoute = createRoute({
  method: "get",
  path: "/v1/me",
  summary: "The signed-in user: proves the bearer is accepted and belongs to a user",
  security: [{ [bearerAuth]: [] }],
  responses: {
    200: {
      description: "The user the bearer maps to. Cache-Control: private, no-store",
      content: { "application/json": { schema: MeResponse } },
    },
    401: problem("No valid bearer token (`unauthenticated`)"),
    403: problem("The token is valid but belongs to no user (`unknown_user`)"),
  },
});

/**
 * The session check: `GET /v1/me`. The web app calls it after signing in, so the API sees the
 * bearer and a token for nobody shows as 403 before any screen loads data.
 */
export function sessionRouter(): OpenAPIHono<ApiEnv> {
  const router = new OpenAPIHono<ApiEnv>();
  router.openapi(meRoute, (c) => {
    c.header("Cache-Control", "private, no-store");
    return c.json({ userId: c.get("userId") }, 200);
  });
  return router;
}
