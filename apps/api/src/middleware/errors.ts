import type { ErrorHandler, MiddlewareHandler, NotFoundHandler } from "hono";
import { HTTPException } from "hono/http-exception";
import { ProblemError, problemResponse } from "../problem.ts";
import type { ApiEnv } from "../types.ts";

/**
 * Turns anything thrown into problem JSON. A `ProblemError` keeps its code and headers; an
 * `HTTPException` maps by status; everything else is a 500 with no message and no stack.
 */
export function toProblem(error: unknown): Response {
  if (error instanceof ProblemError) {
    return problemResponse(error.code, { detail: error.detail, headers: error.headers });
  }
  if (error instanceof HTTPException) {
    if (error.status === 400) return problemResponse("invalid_request");
    if (error.status === 401) {
      return problemResponse("unauthenticated", { headers: { "WWW-Authenticate": "Bearer" } });
    }
    if (error.status === 404) return problemResponse("not_found");
  }
  return problemResponse("internal");
}

/** Used as `app.onError`: Hono catches a thrown `Error` where it is thrown and calls this. */
export const onError: ErrorHandler<ApiEnv> = (error) => toProblem(error);

export const notFound: NotFoundHandler<ApiEnv> = () => problemResponse("not_found");

/** Catches what Hono rethrows (a thrown value that is not an `Error`). */
export function errors(): MiddlewareHandler<ApiEnv> {
  return async (c, next) => {
    try {
      await next();
    } catch (error) {
      c.res = toProblem(error);
    }
  };
}
