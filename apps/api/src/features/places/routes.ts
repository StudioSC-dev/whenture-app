import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import {
  PlaceSearchAccepted as PlaceSearchAcceptedSchema,
  PlaceSearchPath,
  PlaceSearchRequest as PlaceSearchRequestSchema,
  PlaceSearchResult as PlaceSearchResultSchema,
} from "@whenture/contracts";
import { sql } from "drizzle-orm";
import { idempotentWrite, requireIdempotencyKey } from "../../idempotency.ts";
import { ProblemError } from "../../problem.ts";
import type { ApiEnv, AppDeps } from "../../types.ts";
import { bearerAuth } from "../prices/routes.ts";
import { IdempotencyHeaders, invalidRequest, problem, writeResponses } from "../trips/routes.ts";
import { conflict, mapUniqueViolation, rows } from "../trips/service/shared.ts";

/*
 * Place search is a queued lookup, not a proxy: the request stores the search, asks for a run and
 * returns at once. The place lookup runner, outside every request, asks the provider; the client
 * polls. A poll of an unfinished search waits up to 2 seconds for the runner, so a host that gives
 * the process CPU only during requests still finishes it. This module reaches no places port,
 * directly or through any import: it sees the runner only as `deps.lookups`.
 */

const PlaceSearchRequest = PlaceSearchRequestSchema.meta({}).openapi("PlaceSearchRequest");
const PlaceSearchAccepted = PlaceSearchAcceptedSchema.meta({}).openapi("PlaceSearchAccepted");
const PlaceSearchResult = PlaceSearchResultSchema.meta({}).openapi("PlaceSearchResult");

export const createSearchRoute = createRoute({
  method: "post",
  path: "/v1/place-searches",
  summary: "Queue a place search; poll its result",
  security: [{ [bearerAuth]: [] }],
  request: {
    headers: IdempotencyHeaders,
    body: { required: true, content: { "application/json": { schema: PlaceSearchRequest } } },
  },
  responses: {
    202: {
      description: "Queued",
      content: { "application/json": { schema: PlaceSearchAccepted } },
    },
    ...writeResponses,
  },
});

export const searchResultRoute = createRoute({
  method: "get",
  path: "/v1/place-searches/{searchId}",
  summary: "The caller's place search: queued, running, done with candidates, or failed",
  security: [{ [bearerAuth]: [] }],
  request: { params: PlaceSearchPath },
  responses: {
    200: {
      description: "The lookup. `queued` and `running` come with `Retry-After: 1`",
      content: { "application/json": { schema: PlaceSearchResult } },
    },
    304: { description: "Not modified: the `If-None-Match` validator matches" },
    400: problem("Invalid parameters (`invalid_request`)"),
    401: problem("No valid bearer token (`unauthenticated`)"),
    403: problem("The token is valid but belongs to no user (`unknown_user`)"),
    404: problem("No such search for the caller (`not_found`)"),
  },
});

type LookupRow = {
  status: "queued" | "running" | "done" | "failed";
  results: unknown;
  error: string | null;
};

/** The place search routes. They write only `place_lookup`; the runner does the rest. */
export function placesRouter(deps: AppDeps): OpenAPIHono<ApiEnv> {
  const router = new OpenAPIHono<ApiEnv>({
    defaultHook: (result) => {
      if (!result.success) throw invalidRequest(result.error.issues);
    },
  });
  router.on("POST", "/v1/place-searches", requireIdempotencyKey());

  router.openapi(createSearchRoute, async (c) => {
    const search = c.req.valid("json");
    const userId = c.get("userId");
    const response = await idempotentWrite(deps.db, c, search, async (tx) =>
      mapUniqueViolation(async () => {
        const used = await rows<{ id: string }>(
          tx,
          sql`SELECT id FROM app.place_lookup WHERE id = ${search.id}`,
        );
        if (used.length > 0) throw conflict("The search id is already used");
        await tx.execute(sql`
          INSERT INTO app.place_lookup (id, kind, user_id, query, near_lat, near_lng)
          VALUES (${search.id}, 'search', ${userId}, ${search.query},
                  ${search.near?.lat ?? null}, ${search.near?.lng ?? null})`);
        return { status: 202, body: { id: search.id, status: "queued" } };
      }),
    );
    // Committed. A replay too: the process that took the first request may be gone.
    deps.lookups?.start();
    return response as never;
  });

  router.openapi(searchResultRoute, async (c) => {
    const { searchId } = c.req.valid("param");
    const read = async () => {
      const [found] = (await deps.db.execute(sql`
        SELECT status, results, error FROM app.place_lookup
         WHERE id = ${searchId} AND kind = 'search' AND user_id = ${c.get("userId")}`)) as unknown as LookupRow[];
      return found;
    };
    let row = await read();
    if (deps.lookups !== undefined && (row?.status === "queued" || row?.status === "running")) {
      const { signal } = c.req.raw;
      deps.lookups.start();
      await deps.lookups.attempted(searchId, signal);
      // Nobody is left to answer once the client has gone, so it reads nothing more.
      if (!signal.aborted) row = await read();
    }
    if (row === undefined) throw new ProblemError("not_found", { detail: "No such search" });
    if (row.status === "queued" || row.status === "running") {
      c.header("Retry-After", "1");
      return c.json({ id: searchId, status: row.status }, 200);
    }
    if (row.status === "failed") {
      const reason =
        row.error === "rate_limited" || row.error === "bad_request" ? row.error : "unavailable";
      return c.json({ id: searchId, status: "failed" as const, reason }, 200);
    }
    const candidates = Array.isArray(row.results) ? row.results.slice(0, 10) : [];
    return c.json({ id: searchId, status: "done" as const, candidates }, 200);
  });
  return router;
}
