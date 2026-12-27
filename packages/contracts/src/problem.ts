import { z } from "zod";

/** The closed code set of `Problem`, the error schema of the price routes. */
const PRICE_PROBLEM_CODES = [
  "unauthenticated",
  "unknown_user",
  "invalid_request",
  "not_found",
  "internal",
] as const;

/** Every code the API can return; `TripProblem` lists all of them. */
export const ProblemCode = z.enum([
  ...PRICE_PROBLEM_CODES,
  "forbidden",
  "conflict",
  "idempotency_key_required",
  "idempotency_key_reused",
]);
export type ProblemCode = z.infer<typeof ProblemCode>;

const problemFields = {
  type: z.string().default("about:blank"),
  title: z.string(),
  status: z.number().int().min(400).max(599),
  detail: z.string().optional(),
  instance: z.string().optional(),
};

/** RFC 9457 problem details plus a stable machine-readable `code`; closed to the price routes' codes. */
export const Problem = z.object({ ...problemFields, code: z.enum(PRICE_PROBLEM_CODES) });
export type Problem = z.infer<typeof Problem>;

/**
 * The error schema of the trip and place-search routes. `code` is an open list: clients accept a
 * code they do not know, and the OpenAPI document declares it with `x-extensible-enum` and no
 * `enum`, the form the oasdiff gate lets grow without a breaking change.
 */
export const TripProblem = z.object({
  ...problemFields,
  code: z
    .string()
    .min(1)
    .meta({ "x-extensible-enum": [...ProblemCode.options] }),
});
export type TripProblem = z.infer<typeof TripProblem>;
