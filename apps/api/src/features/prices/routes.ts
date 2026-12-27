import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import {
  MonthPath,
  MonthQuery,
  MonthResponse as MonthResponseSchema,
  Problem as ProblemSchema,
  YearQuery,
  YearResponse as YearResponseSchema,
} from "@whenture/contracts";
import { ProblemError } from "../../problem.ts";
import type { ApiEnv, AppDeps } from "../../types.ts";
import { pricesHandlers } from "./handlers.ts";

/** Name of the bearer security scheme; `createApp` registers it as a component. */
export const bearerAuth = "bearerAuth";

/**
 * Component names in the OpenAPI document. `.meta({})` makes a copy first: a contract schema built
 * before `@hono/zod-openapi` was imported has no `.openapi()`, a fresh copy always does.
 */
const Problem = ProblemSchema.meta({}).openapi("Problem");
const YearResponse = YearResponseSchema.meta({}).openapi("YearResponse");
const MonthResponse = MonthResponseSchema.meta({}).openapi("MonthResponse");

const problem = (description: string) => ({
  description,
  content: { "application/problem+json": { schema: Problem } },
});

const commonResponses = {
  304: { description: "Not modified: the `If-None-Match` validator matches" },
  400: problem("Invalid parameters (`invalid_request`); `detail` names the fields"),
  401: problem("No valid bearer token (`unauthenticated`)"),
  403: problem("The token is valid but belongs to no user (`unknown_user`)"),
} as const;

export const yearRoute = createRoute({
  method: "get",
  path: "/v1/year",
  summary: "Year view: a score per month for each destination",
  security: [{ [bearerAuth]: [] }],
  request: { query: YearQuery },
  responses: {
    200: {
      description:
        "12 months from `from` for every destination. Cache-Control: private, max-age=300; weak ETag",
      content: { "application/json": { schema: YearResponse } },
    },
    ...commonResponses,
  },
});

export const monthRoute = createRoute({
  method: "get",
  path: "/v1/destinations/{destinationId}/month",
  summary: "Month view: the stored flight quotes for each date of a month",
  security: [{ [bearerAuth]: [] }],
  request: { params: MonthPath, query: MonthQuery },
  responses: {
    200: {
      description:
        "Every date of the month with its preferred and cheapest quote, or null. Cache-Control: private, max-age=300; weak ETag",
      content: { "application/json": { schema: MonthResponse } },
    },
    ...commonResponses,
    404: problem("No such destination, or no active route from `origin` with the cabin"),
  },
});

/** A failed parameter check becomes 400 `invalid_request` naming the fields. */
function invalidRequest(issues: readonly { path: readonly PropertyKey[] }[]): ProblemError {
  const fields = [...new Set(issues.map((issue) => String(issue.path[0] ?? "")))].filter(Boolean);
  return new ProblemError("invalid_request", {
    detail: `Invalid parameter: ${fields.join(", ") || "request"}`,
  });
}

/** The prices feature: `GET /v1/year` and `GET /v1/destinations/{destinationId}/month`. */
export function pricesRouter(deps: AppDeps): OpenAPIHono<ApiEnv> {
  const router = new OpenAPIHono<ApiEnv>({
    defaultHook: (result) => {
      if (!result.success) throw invalidRequest(result.error.issues);
    },
  });
  const handlers = pricesHandlers(deps);
  router.openapi(yearRoute, handlers.year);
  router.openapi(monthRoute, handlers.month);
  return router;
}
