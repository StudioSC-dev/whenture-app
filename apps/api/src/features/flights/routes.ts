import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import {
  FlightLookupPath,
  FlightLookupQueued as FlightLookupQueuedSchema,
  FlightLookupRequest as FlightLookupRequestSchema,
  FlightLookupResult as FlightLookupResultSchema,
} from "@whenture/contracts";
import { sql } from "drizzle-orm";
import { idempotentWrite, requireIdempotencyKey } from "../../idempotency.ts";
import { ProblemError } from "../../problem.ts";
import type { ApiEnv, AppDeps } from "../../types.ts";
import { bearerAuth } from "../prices/routes.ts";
import { IdempotencyHeaders, invalidRequest, problem } from "../trips/routes.ts";
import { conflict, mapUniqueViolation, rows } from "../trips/service/shared.ts";
import { type FlightLookups, LEGS_VERSION } from "./types.ts";

/*
 * A flight lookup is queued, like a place search: the request stores the lookup and returns at
 * once; the flight lookup runner, outside every request, calls the source; the client polls. A
 * poll of an unfinished lookup waits up to 2 seconds for the runner. This module reaches no flight
 * schedules port, directly or through any import: it sees the runner only as `lookups`.
 *
 * The router is mounted before the ETag middleware, so a poll never answers 304: an unfinished
 * lookup's answer changes without its body telling a cache so.
 */

/** A lookup older than this is not served. */
const SERVED_FOR = "7 days";

const FlightLookupRequest = FlightLookupRequestSchema.meta({}).openapi("FlightLookupRequest");
const FlightLookupQueued = FlightLookupQueuedSchema.meta({}).openapi("FlightLookupQueued");
const FlightLookupResult = FlightLookupResultSchema.meta({}).openapi("FlightLookupResult");

export const createLookupRoute = createRoute({
  method: "post",
  path: "/v1/flight-lookups",
  summary: "Queue a lookup of a flight's schedule by its number and date; poll its result",
  security: [{ [bearerAuth]: [] }],
  request: {
    headers: IdempotencyHeaders,
    body: { required: true, content: { "application/json": { schema: FlightLookupRequest } } },
  },
  responses: {
    202: {
      description: "Queued",
      content: { "application/json": { schema: FlightLookupQueued } },
    },
    400: problem(
      "Invalid body (`invalid_request`), or a missing or malformed Idempotency-Key (`idempotency_key_required`)",
    ),
    401: problem("No valid bearer token or session (`unauthenticated`)"),
    403: problem(
      "No user for the token (`unknown_user`), or a session's write from another origin (`forbidden`)",
    ),
    409: problem("The lookup id is already used (`conflict`)"),
    422: problem("The Idempotency-Key was used for another request (`idempotency_key_reused`)"),
  },
});

export const lookupResultRoute = createRoute({
  method: "get",
  path: "/v1/flight-lookups/{lookupId}",
  summary: "The caller's flight lookup: queued, running, done with legs, or failed",
  security: [{ [bearerAuth]: [] }],
  request: { params: FlightLookupPath },
  responses: {
    200: {
      description:
        "The lookup, with `Cache-Control: private, no-store`. `queued` and `running` come with `Retry-After: 1`",
      content: { "application/json": { schema: FlightLookupResult } },
    },
    400: problem("Invalid parameters (`invalid_request`)"),
    401: problem("No valid bearer token (`unauthenticated`)"),
    403: problem("The token is valid but belongs to no user (`unknown_user`)"),
    404: problem("No such lookup for the caller in the last 7 days (`not_found`)"),
  },
});

type LookupRow = {
  status: "queued" | "running" | "done" | "failed";
  legs: unknown;
  legsVersion: number;
  attribution: string | null;
  attributionUrl: string | null;
  busyToday: boolean | null;
  error: string | null;
};

const REASONS: ReadonlySet<string> = new Set(["not_found", "limit_reached", "bad_request"]);

/** The flight lookup routes. They write only `flight_lookup`; the runner does the rest. */
export function flightsRouter(deps: AppDeps, lookups?: FlightLookups): OpenAPIHono<ApiEnv> {
  const router = new OpenAPIHono<ApiEnv>({
    defaultHook: (result) => {
      if (!result.success) throw invalidRequest(result.error.issues);
    },
  });
  router.on("POST", "/v1/flight-lookups", requireIdempotencyKey());

  router.openapi(createLookupRoute, async (c) => {
    const lookup = c.req.valid("json");
    const userId = c.get("userId");
    const response = await idempotentWrite(deps.db, c, lookup, async (tx) =>
      mapUniqueViolation(async () => {
        const used = await rows<{ id: string }>(
          tx,
          sql`SELECT id FROM app.flight_lookup WHERE id = ${lookup.id}`,
        );
        if (used.length > 0) throw conflict("The lookup id is already used");
        await tx.execute(sql`
          INSERT INTO app.flight_lookup (id, user_id, flight_number, flight_date)
          VALUES (${lookup.id}, ${userId}, ${lookup.flightNumber}, ${lookup.date})`);
        return { status: 202, body: { id: lookup.id, status: "queued" } };
      }),
    );
    // Committed. A replay too: the process that took the first request may be gone.
    lookups?.start();
    return response as never;
  });

  // Every answer to a signed-in caller's poll, a 404 included, is for that caller only.
  router.on("GET", "/v1/flight-lookups/:lookupId", async (c, next) => {
    await next();
    c.res.headers.set("Cache-Control", "private, no-store");
  });

  router.openapi(lookupResultRoute, async (c) => {
    const { lookupId } = c.req.valid("param");
    const read = async () => {
      const [found] = (await deps.db.execute(sql`
        SELECT status, legs, legs_version AS "legsVersion", attribution,
               attribution_url AS "attributionUrl",
               busy_today AS "busyToday", error
          FROM app.flight_lookup
         WHERE id = ${lookupId} AND user_id = ${c.get("userId")}
           AND created_at >= now() - ${SERVED_FOR}::interval`)) as unknown as LookupRow[];
      return found;
    };
    let row = await read();
    if (lookups !== undefined && (row?.status === "queued" || row?.status === "running")) {
      const { signal } = c.req.raw;
      lookups.start();
      await lookups.attempted(lookupId, signal);
      // Nobody is left to answer once the client has gone, so it reads nothing more.
      if (!signal.aborted) row = await read();
    }
    if (row === undefined) throw new ProblemError("not_found", { detail: "No such lookup" });
    if (row.status === "queued" || row.status === "running") {
      c.header("Retry-After", "1");
      return c.json({ id: lookupId, status: row.status }, 200);
    }
    const busyToday = row.busyToday === true;
    const failed = (reason: string) =>
      c.json({ id: lookupId, status: "failed" as const, reason, busyToday }, 200);
    if (row.status === "failed") {
      return failed(row.error !== null && REASONS.has(row.error) ? row.error : "unavailable");
    }
    // Stored JSONB is read only in the version it was written in, and checked before it is served.
    const done = FlightLookupResultSchema.safeParse({
      id: lookupId,
      status: "done",
      legs: row.legs,
      attribution: row.attribution,
      attributionUrl: row.attributionUrl,
      busyToday,
    });
    if (row.legsVersion !== LEGS_VERSION || !done.success) {
      deps.log.error({ lookupId }, "flight lookup stored result unreadable");
      return failed("unavailable");
    }
    return c.json(done.data, 200);
  });
  return router;
}
