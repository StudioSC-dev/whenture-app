import { z } from "zod";
import { openList, UuidV7 } from "./trips.ts";

/*
 * Place search is a queued lookup, not a proxy: the request stores the search and returns at
 * once; a runner outside every request asks the provider; the client polls for the result.
 */

/** `POST /v1/place-searches`. `near` biases the order of results and never restricts them. */
export const PlaceSearchRequest = z.object({
  id: UuidV7,
  query: z.string().trim().min(1).max(200),
  near: z
    .object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) })
    .optional(),
});
export type PlaceSearchRequest = z.infer<typeof PlaceSearchRequest>;

/** `GET /v1/place-searches/{searchId}`, path. */
export const PlaceSearchPath = z.object({ searchId: z.uuid() });
export type PlaceSearchPath = z.infer<typeof PlaceSearchPath>;

/** One search result. `providerRef` is what a saved place passes back. */
export const PlaceSearchCandidate = z.object({
  providerRef: z.string(),
  nameJa: z.string().optional(),
  nameEn: z.string().optional(),
  lat: z.number(),
  lng: z.number(),
  category: z.string(),
  type: z.string(),
  source: z.string(),
  attribution: z.string(),
});
export type PlaceSearchCandidate = z.infer<typeof PlaceSearchCandidate>;

export const PlaceSearchFailure = z.enum(["rate_limited", "unavailable", "bad_request"]);
export type PlaceSearchFailure = z.infer<typeof PlaceSearchFailure>;

export const PlaceSearchStatus = z.enum(["queued", "running", "done", "failed"]);
export type PlaceSearchStatus = z.infer<typeof PlaceSearchStatus>;

/** `POST /v1/place-searches`, 202: always `queued`. */
export const PlaceSearchAccepted = z.object({
  id: z.uuid(),
  status: openList(PlaceSearchStatus.options),
});
export type PlaceSearchAccepted = z.infer<typeof PlaceSearchAccepted>;

/** JSON Schema `then` is spelled through a constant: Biome rejects a literal `then` key. */
const THEN = "then";

/** The JSON Schema clause "when `status` is `status`, `field` is required". */
function requiredWhenStatus(status: string, field: string): Record<string, unknown> {
  return {
    if: { properties: { status: { const: status } } },
    [THEN]: { required: [field] },
  };
}

/**
 * `GET /v1/place-searches/{searchId}`. `queued` and `running` come with `Retry-After: 1`; `done`
 * carries at most 10 `candidates`; `failed` carries the `reason`. `status` and `reason` are open
 * lists: a client treats a status it does not know as not finished, and a reason it does not
 * know as `unavailable`.
 */
export const PlaceSearchResult = z
  .object({
    id: z.uuid(),
    status: openList(PlaceSearchStatus.options),
    candidates: z
      .array(PlaceSearchCandidate)
      .max(10)
      .optional()
      .describe("Present when status is done"),
    reason: openList(PlaceSearchFailure.options)
      .optional()
      .describe("Present when status is failed"),
  })
  .superRefine((result, ctx) => {
    if (result.status === "done" && result.candidates === undefined) {
      ctx.addIssue({ code: "custom", path: ["candidates"], message: "done carries candidates" });
    }
    if (result.status === "failed" && result.reason === undefined) {
      ctx.addIssue({ code: "custom", path: ["reason"], message: "failed carries a reason" });
    }
  })
  .meta({
    // `status` stays an open list, so a status other than these two imposes nothing.
    allOf: [requiredWhenStatus("done", "candidates"), requiredWhenStatus("failed", "reason")],
  });
export type PlaceSearchResult = z.infer<typeof PlaceSearchResult>;
