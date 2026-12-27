import { type MonthPath, type MonthQuery, ProblemCode } from "@whenture/contracts";
import type { ApiClient } from "./client.ts";
import type { components } from "./schema.gen.ts";

export type MonthResponse = components["schemas"]["MonthResponse"];

/** A failed API call, reduced to what the route needs to pick an error state. */
export class ApiRequestError extends Error {
  /** The API's problem code when the body carried a known one, else null. */
  readonly problemCode: ProblemCode | null;
  /** The HTTP status, or null when no response arrived (network failure). */
  readonly status: number | null;

  constructor(status: number | null, problemCode: ProblemCode | null) {
    super(problemCode ?? "request failed");
    this.name = "ApiRequestError";
    this.status = status;
    this.problemCode = problemCode;
  }
}

function problemCodeOf(body: unknown): ProblemCode | null {
  if (typeof body !== "object" || body === null || !("code" in body)) return null;
  const parsed = ProblemCode.safeParse(body.code);
  return parsed.success ? parsed.data : null;
}

export interface MonthRequest {
  path: MonthPath;
  query: MonthQuery;
}

/** One `GET /v1/destinations/{destinationId}/month` through the typed client. */
export async function fetchMonth(
  client: ApiClient,
  request: MonthRequest,
  signal?: AbortSignal,
): Promise<MonthResponse> {
  let result: Awaited<ReturnType<typeof callMonth>>;
  try {
    result = await callMonth(client, request, signal);
  } catch (error) {
    if (error instanceof Error && error.name === "MissingBearerError") throw error;
    throw new ApiRequestError(null, null);
  }
  if (result.data !== undefined) return result.data;
  throw new ApiRequestError(result.response.status, problemCodeOf(result.error));
}

function callMonth(client: ApiClient, request: MonthRequest, signal: AbortSignal | undefined) {
  return client.GET("/v1/destinations/{destinationId}/month", {
    params: { path: request.path, query: request.query },
    ...(signal ? { signal } : {}),
  });
}
