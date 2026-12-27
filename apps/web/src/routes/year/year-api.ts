import { ProblemCode } from "@whenture/contracts";
import type { ApiClient } from "../../api/client.ts";
import { ApiRequestError } from "../../api/month.ts";
import type { components } from "../../api/schema.gen.ts";

export type YearResponse = components["schemas"]["YearResponse"];

export interface YearRequest {
  /** "Show local": sent as `local=true` when on; when off the request has no query string. */
  local: boolean;
}

function problemCodeOf(body: unknown): ProblemCode | null {
  if (typeof body !== "object" || body === null || !("code" in body)) return null;
  const parsed = ProblemCode.safeParse(body.code);
  return parsed.success ? parsed.data : null;
}

/** One `GET /v1/year` through the typed client. */
export async function fetchYear(
  client: ApiClient,
  request: YearRequest,
  signal?: AbortSignal,
): Promise<YearResponse> {
  let result: Awaited<ReturnType<typeof callYear>>;
  try {
    result = await callYear(client, request, signal);
  } catch (error) {
    if (error instanceof Error && error.name === "MissingBearerError") throw error;
    throw new ApiRequestError(null, null);
  }
  if (result.data !== undefined) return result.data;
  throw new ApiRequestError(result.response.status, problemCodeOf(result.error));
}

function callYear(client: ApiClient, request: YearRequest, signal: AbortSignal | undefined) {
  return client.GET("/v1/year", {
    params: request.local ? { query: { local: "true" } } : {},
    ...(signal ? { signal } : {}),
  });
}
