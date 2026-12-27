import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import {
  BookingsResponse as BookingsResponseSchema,
  BudgetSummary as BudgetSummarySchema,
  CreateTripRequest as CreateTripRequestSchema,
  ItineraryResponse as ItineraryResponseSchema,
  TripChangesRequest as TripChangesRequestSchema,
  TripListQuery,
  TripListResponse as TripListResponseSchema,
  TripPath,
  TripProblem as TripProblemSchema,
  TripWriteResponse as TripWriteResponseSchema,
} from "@whenture/contracts";
import { IDEMPOTENCY_HEADER, idempotentWrite, requireIdempotencyKey } from "../../idempotency.ts";
import { ProblemError } from "../../problem.ts";
import type { ApiEnv, AppDeps } from "../../types.ts";
import type { FileStorage } from "../files/storage.ts";
import { bearerAuth } from "../prices/routes.ts";
import { getBookings, getBudget, getItinerary, getTripList } from "./reads.ts";
import { applyTripChanges, createTrip, type RemovedFile } from "./service/index.ts";

/** Component names in the OpenAPI document; `.meta({})` copies first (see the prices routes). */
const TripProblem = TripProblemSchema.meta({}).openapi("TripProblem");
const TripListResponse = TripListResponseSchema.meta({}).openapi("TripListResponse");
const CreateTripRequest = CreateTripRequestSchema.meta({}).openapi("CreateTripRequest");
const TripWriteResponse = TripWriteResponseSchema.meta({}).openapi("TripWriteResponse");
const TripChangesRequest = TripChangesRequestSchema.meta({}).openapi("TripChangesRequest");
const ItineraryResponse = ItineraryResponseSchema.meta({}).openapi("ItineraryResponse");
const BookingsResponse = BookingsResponseSchema.meta({}).openapi("BookingsResponse");
const BudgetSummary = BudgetSummarySchema.meta({}).openapi("BudgetSummary");

/** The `Idempotency-Key` request header every write route requires. */
export const IdempotencyHeaders = z.object({
  "idempotency-key": z.string().min(1).max(255).openapi({
    description:
      "1 to 255 visible ASCII characters; the same key and body replays the stored answer",
  }),
});

export const problem = (description: string) => ({
  description,
  content: { "application/problem+json": { schema: TripProblem } },
});

const readResponses = {
  400: problem("Invalid parameters (`invalid_request`)"),
  401: problem("No valid bearer token (`unauthenticated`)"),
  403: problem("The token is valid but belongs to no user (`unknown_user`)"),
  404: problem("No such trip, or the caller is not a member (`not_found`)"),
} as const;

export const writeResponses = {
  400: problem(
    "Invalid body (`invalid_request`), or a missing or malformed Idempotency-Key (`idempotency_key_required`)",
  ),
  401: problem("No valid bearer token (`unauthenticated`)"),
  403: problem(
    "No user for the token (`unknown_user`), or the role lacks the action (`forbidden`)",
  ),
  404: problem("No such trip or row, or the caller is not a member (`not_found`)"),
  409: problem("A rule is broken against current data; `detail` names it (`conflict`)"),
  422: problem("The Idempotency-Key was used for another request (`idempotency_key_reused`)"),
} as const;

export const listTripsRoute = createRoute({
  method: "get",
  path: "/v1/trips",
  summary: "The caller's live trips, newest first, with cursor pagination",
  security: [{ [bearerAuth]: [] }],
  request: { query: TripListQuery },
  responses: {
    200: {
      description: "One page of trips; `nextCursor` is null on the last page",
      content: { "application/json": { schema: TripListResponse } },
    },
    ...readResponses,
  },
});

export const createTripRoute = createRoute({
  method: "post",
  path: "/v1/trips",
  summary: "Create a trip, optionally with its cities; the caller becomes its admin",
  security: [{ [bearerAuth]: [] }],
  request: {
    headers: IdempotencyHeaders,
    body: { required: true, content: { "application/json": { schema: CreateTripRequest } } },
  },
  responses: {
    201: {
      description: "Created",
      content: { "application/json": { schema: TripWriteResponse } },
    },
    ...writeResponses,
  },
});

export const itineraryRoute = createRoute({
  method: "get",
  path: "/v1/trips/{tripId}",
  summary: "The itinerary: trip, cities, days, stops in order and legs",
  security: [{ [bearerAuth]: [] }],
  request: { params: TripPath },
  responses: {
    200: {
      description: "The whole itinerary. Cache-Control: private, no-cache; weak ETag",
      content: { "application/json": { schema: ItineraryResponse } },
    },
    304: { description: "Not modified: the `If-None-Match` validator matches" },
    ...readResponses,
  },
});

export const changesRoute = createRoute({
  method: "post",
  path: "/v1/trips/{tripId}/changes",
  summary: "Apply 1 to 100 trip changes atomically, in order",
  security: [{ [bearerAuth]: [] }],
  request: {
    params: TripPath,
    headers: IdempotencyHeaders,
    body: { required: true, content: { "application/json": { schema: TripChangesRequest } } },
  },
  responses: {
    200: {
      description: "Applied; the trip's new version",
      content: { "application/json": { schema: TripWriteResponse } },
    },
    ...writeResponses,
  },
});

export const budgetRoute = createRoute({
  method: "get",
  path: "/v1/trips/{tripId}/budget",
  summary: "The working budget: estimate, actuals, projected total and the locked baseline",
  security: [{ [bearerAuth]: [] }],
  request: { params: TripPath },
  responses: {
    200: {
      description: "The budget summary. Amounts in different currencies are never added",
      content: { "application/json": { schema: BudgetSummary } },
    },
    304: { description: "Not modified: the `If-None-Match` validator matches" },
    ...readResponses,
    409: problem("A stored budget figure is beyond the largest safe integer (`conflict`)"),
  },
});

export const bookingsRoute = createRoute({
  method: "get",
  path: "/v1/trips/{tripId}/bookings",
  summary: "The trip's bookings, cancelled ones included, in the order they start",
  security: [{ [bearerAuth]: [] }],
  request: { params: TripPath },
  responses: {
    200: {
      description: "The bookings as printed. Cache-Control: private, no-cache; weak ETag",
      content: { "application/json": { schema: BookingsResponse } },
    },
    304: { description: "Not modified: the `If-None-Match` validator matches" },
    ...readResponses,
  },
});

/** A failed schema check becomes 400 `invalid_request` naming the fields. */
export function invalidRequest(issues: readonly { path: readonly PropertyKey[] }[]): ProblemError {
  const fields = [...new Set(issues.map((issue) => issue.path.map(String).join(".")))].filter(
    Boolean,
  );
  return new ProblemError("invalid_request", {
    detail: `Invalid field: ${fields.slice(0, 5).join(", ") || "request"}`,
  });
}

/** Reads change with every write; clients revalidate with the ETag. */
const CACHE_CONTROL = "private, no-cache";

/**
 * The trip routes. Writes go through the trip change service, each in one transaction. `files` is
 * the store the objects of removed files are deleted from; without it the rows alone are removed.
 */
export function tripsRouter(deps: AppDeps, files?: FileStorage): OpenAPIHono<ApiEnv> {
  const router = new OpenAPIHono<ApiEnv>({
    defaultHook: (result) => {
      if (!result.success) throw invalidRequest(result.error.issues);
    },
  });
  // Before the body is validated: a write without a usable key writes nothing.
  router.on("POST", ["/v1/trips", "/v1/trips/:tripId/changes"], requireIdempotencyKey());

  router.openapi(listTripsRoute, async (c) => {
    const query = c.req.valid("query");
    const body = await getTripList(deps, c.get("userId"), query.cursor ?? null, query.limit ?? 50);
    c.header("Cache-Control", CACHE_CONTROL);
    return c.json(body, 200);
  });
  router.openapi(createTripRoute, async (c) => {
    const input = c.req.valid("json");
    const userId = c.get("userId");
    return (await idempotentWrite(deps.db, c, input, async (tx) => ({
      status: 201,
      body: await createTrip(tx, { userId, origin: "api" }, input),
    }))) as never;
  });
  router.openapi(itineraryRoute, async (c) => {
    const { tripId } = c.req.valid("param");
    const body = await getItinerary(deps, c.get("userId"), tripId);
    c.header("Cache-Control", CACHE_CONTROL);
    return c.json(body, 200);
  });
  router.openapi(changesRoute, async (c) => {
    const { tripId } = c.req.valid("param");
    const request = c.req.valid("json");
    const userId = c.get("userId");
    const removed: RemovedFile[] = [];
    const response = await idempotentWrite(deps.db, c, request, async (tx) => ({
      status: 200,
      body: await applyTripChanges(tx, { userId, origin: "api" }, tripId, request.changes, removed),
    }));
    for (const file of removed) files?.discard(file);
    // Committed: a saved place may have queued a lookup for its details.
    if (request.changes.some((change) => "place" in change && change.place?.source === "saved")) {
      deps.lookups?.start();
    }
    return response as never;
  });
  router.openapi(budgetRoute, async (c) => {
    const { tripId } = c.req.valid("param");
    const body = await getBudget(deps, c.get("userId"), tripId);
    c.header("Cache-Control", CACHE_CONTROL);
    return c.json(body, 200);
  });
  router.openapi(bookingsRoute, async (c) => {
    const { tripId } = c.req.valid("param");
    const body = await getBookings(deps, c.get("userId"), tripId);
    c.header("Cache-Control", CACHE_CONTROL);
    return c.json(body, 200);
  });
  return router;
}

export { IDEMPOTENCY_HEADER };
